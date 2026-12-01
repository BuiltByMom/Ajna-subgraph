import { createMockedFunction, newMockEvent } from "matchstick-as"
import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts"

import { DelegateChanged, DelegateVotesChanged } from "../../generated/AjnaToken/AjnaToken"
import { Transfer } from "../../generated/BurnWrappedAjna/BurnWrappedAjna"
import {
  DelegateRewardClaimed,
  DistributionPeriodStarted,
  FundTreasury,
  FundedSlateUpdated,
  ProposalCreated,
  ProposalExecuted,
  VoteCast
} from "../../generated/GrantFund/GrantFund"
import { placeEvent } from "./common"

// Each creator places its event (emitter, block, log index) and then lists the event's parameters
// in the order the ABI declares them.

function addressParam(name: string, value: Address): ethereum.EventParam {
  return new ethereum.EventParam(name, ethereum.Value.fromAddress(value))
}

function uintParam(name: string, value: BigInt): ethereum.EventParam {
  return new ethereum.EventParam(name, ethereum.Value.fromUnsignedBigInt(value))
}

function uint(value: BigInt): ethereum.Value {
  return ethereum.Value.fromUnsignedBigInt(value)
}

/******************/
/*** Grant fund ***/
/******************/

export function createFundTreasuryEvent(
  fund: Address,
  blockNumber: i32,
  logIndex: i32,
  amount: BigInt,
  treasuryBalance: BigInt
): FundTreasury {
  const event = changetype<FundTreasury>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [uintParam("amount", amount), uintParam("treasuryBalance", treasuryBalance)]
  return event
}

export function createDistributionPeriodStartedEvent(
  fund: Address,
  blockNumber: i32,
  logIndex: i32,
  distributionId: i32,
  startBlock: i32,
  endBlock: i32
): DistributionPeriodStarted {
  const event = changetype<DistributionPeriodStarted>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [
    uintParam("distributionId", BigInt.fromI32(distributionId)),
    uintParam("startBlock", BigInt.fromI32(startBlock)),
    uintParam("endBlock", BigInt.fromI32(endBlock))
  ]
  return event
}

// The calldata of transfer(recipient, amount), which is all a proposal may ask for. `padding` is
// the 12 bytes above the recipient, which a well-formed call leaves at zero.
export function transferCalldata(recipient: Address, amount: BigInt, padding: string = "000000000000000000000000"): Bytes {
  // The amount as a 32-byte word, highest byte first. A BigInt is kept lowest byte first, with one
  // more byte for the sign when the top bit is set, which Matchstick's own conversion to hex
  // does not accept.
  let amountHex = ""
  for (let i = 31; i >= 0; i--) {
    const byte: u8 = i < amount.length ? amount[i] : 0
    amountHex += byte.toString(16).padStart(2, "0")
  }
  return Bytes.fromHexString("0xa9059cbb" + padding + recipient.toHexString().slice(2) + amountHex)
}

export function createProposalCreatedEvent(
  fund: Address,
  blockNumber: i32,
  logIndex: i32,
  proposalId: BigInt,
  proposer: Address,
  targets: Address[],
  calldatas: Bytes[],
  endBlock: i32,
  description: string
): ProposalCreated {
  const values: BigInt[] = []
  const signatures: string[] = []
  for (let i = 0; i < targets.length; i++) {
    values.push(BigInt.zero())
    signatures.push("")
  }
  const event = changetype<ProposalCreated>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [
    uintParam("proposalId", proposalId),
    addressParam("proposer", proposer),
    new ethereum.EventParam("targets", ethereum.Value.fromAddressArray(targets)),
    new ethereum.EventParam("values", ethereum.Value.fromUnsignedBigIntArray(values)),
    new ethereum.EventParam("signatures", ethereum.Value.fromStringArray(signatures)),
    new ethereum.EventParam("calldatas", ethereum.Value.fromBytesArray(calldatas)),
    uintParam("startBlock", BigInt.fromI32(blockNumber)),
    uintParam("endBlock", BigInt.fromI32(endBlock)),
    new ethereum.EventParam("description", ethereum.Value.fromString(description))
  ]
  return event
}

export function createVoteCastEvent(
  fund: Address,
  blockNumber: i32,
  logIndex: i32,
  voter: Address,
  proposalId: BigInt,
  support: i32,
  weight: BigInt
): VoteCast {
  const event = changetype<VoteCast>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [
    addressParam("voter", voter),
    uintParam("proposalId", proposalId),
    uintParam("support", BigInt.fromI32(support)),
    uintParam("weight", weight),
    new ethereum.EventParam("reason", ethereum.Value.fromString(""))
  ]
  return event
}

export function createFundedSlateUpdatedEvent(
  fund: Address,
  blockNumber: i32,
  logIndex: i32,
  distributionId: i32,
  slateHash: Bytes
): FundedSlateUpdated {
  const event = changetype<FundedSlateUpdated>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [
    uintParam("distributionId", BigInt.fromI32(distributionId)),
    new ethereum.EventParam("fundedSlateHash", ethereum.Value.fromFixedBytes(slateHash))
  ]
  return event
}

export function createProposalExecutedEvent(fund: Address, blockNumber: i32, logIndex: i32, proposalId: BigInt): ProposalExecuted {
  const event = changetype<ProposalExecuted>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [uintParam("proposalId", proposalId)]
  return event
}

export function createDelegateRewardClaimedEvent(
  fund: Address,
  blockNumber: i32,
  logIndex: i32,
  delegatee: Address,
  distributionId: i32,
  rewardClaimed: BigInt
): DelegateRewardClaimed {
  const event = changetype<DelegateRewardClaimed>(newMockEvent())
  placeEvent(event, fund, blockNumber, logIndex)
  event.parameters = [
    addressParam("delegateeAddress", delegatee),
    uintParam("distributionId", BigInt.fromI32(distributionId)),
    uintParam("rewardClaimed", rewardClaimed)
  ]
  return event
}

/******************************/
/*** Grant fund: its answers ***/
/******************************/

const SIG_TREASURY = "treasury():(uint256)"
const SIG_SCREENING_END = "getScreeningStageEndBlock(uint256):(uint256)"
const SIG_FUNDING_END = "getFundingStageEndBlock(uint256):(uint256)"
const SIG_PERIOD_INFO = "getDistributionPeriodInfo(uint24):(uint24,uint48,uint48,uint128,uint256,bytes32)"
const SIG_VOTES_SCREENING = "getVotesScreening(uint24,address):(uint256)"
const SIG_VOTER_INFO = "getVoterInfo(uint24,address):(uint128,uint128,uint256)"
const SIG_SLATE = "getFundedProposalSlate(bytes32):(uint256[])"

export function mockTreasury(fund: Address, treasury: BigInt): void {
  createMockedFunction(fund, "treasury", SIG_TREASURY).returns([uint(treasury)])
}

export function mockTreasuryReverts(fund: Address): void {
  createMockedFunction(fund, "treasury", SIG_TREASURY).reverts()
}

// where the fund says a period's screening and funding stages end, given the block it started in
export function mockStageEnds(fund: Address, startBlock: i32, screeningEnd: i32, fundingEnd: i32): void {
  const start = [uint(BigInt.fromI32(startBlock))]
  createMockedFunction(fund, "getScreeningStageEndBlock", SIG_SCREENING_END)
    .withArgs(start)
    .returns([uint(BigInt.fromI32(screeningEnd))])
  createMockedFunction(fund, "getFundingStageEndBlock", SIG_FUNDING_END)
    .withArgs(start)
    .returns([uint(BigInt.fromI32(fundingEnd))])
}

export function mockStageEndsRevert(fund: Address, startBlock: i32): void {
  const start = [uint(BigInt.fromI32(startBlock))]
  createMockedFunction(fund, "getScreeningStageEndBlock", SIG_SCREENING_END).withArgs(start).reverts()
  createMockedFunction(fund, "getFundingStageEndBlock", SIG_FUNDING_END).withArgs(start).reverts()
}

// What the fund keeps for a period. Its start, end and slate are not read from here.
export function mockPeriodInfo(fund: Address, distributionId: i32, fundsAvailable: BigInt, fundingVotePowerCast: BigInt): void {
  createMockedFunction(fund, "getDistributionPeriodInfo", SIG_PERIOD_INFO)
    .withArgs([uint(BigInt.fromI32(distributionId))])
    .returns([
      uint(BigInt.fromI32(distributionId)),
      uint(BigInt.zero()),
      uint(BigInt.zero()),
      uint(fundsAvailable),
      uint(fundingVotePowerCast),
      ethereum.Value.fromFixedBytes(Bytes.fromHexString("0x" + "00".repeat(32)))
    ])
}

export function mockPeriodInfoReverts(fund: Address, distributionId: i32): void {
  createMockedFunction(fund, "getDistributionPeriodInfo", SIG_PERIOD_INFO)
    .withArgs([uint(BigInt.fromI32(distributionId))])
    .reverts()
}

export function mockScreeningVotingPower(fund: Address, distributionId: i32, voter: Address, votes: BigInt): void {
  createMockedFunction(fund, "getVotesScreening", SIG_VOTES_SCREENING)
    .withArgs([uint(BigInt.fromI32(distributionId)), ethereum.Value.fromAddress(voter)])
    .returns([uint(votes)])
}

export function mockScreeningVotingPowerReverts(fund: Address, distributionId: i32, voter: Address): void {
  createMockedFunction(fund, "getVotesScreening", SIG_VOTES_SCREENING)
    .withArgs([uint(BigInt.fromI32(distributionId)), ethereum.Value.fromAddress(voter)])
    .reverts()
}

// a voter's funding voting power, and what is left of it
export function mockVoterInfo(fund: Address, distributionId: i32, voter: Address, power: BigInt, remaining: BigInt): void {
  createMockedFunction(fund, "getVoterInfo", SIG_VOTER_INFO)
    .withArgs([uint(BigInt.fromI32(distributionId)), ethereum.Value.fromAddress(voter)])
    .returns([uint(power), uint(remaining), uint(BigInt.fromI32(1))])
}

export function mockVoterInfoReverts(fund: Address, distributionId: i32, voter: Address): void {
  createMockedFunction(fund, "getVoterInfo", SIG_VOTER_INFO)
    .withArgs([uint(BigInt.fromI32(distributionId)), ethereum.Value.fromAddress(voter)])
    .reverts()
}

export function mockSlate(fund: Address, slateHash: Bytes, proposalIds: BigInt[]): void {
  createMockedFunction(fund, "getFundedProposalSlate", SIG_SLATE)
    .withArgs([ethereum.Value.fromFixedBytes(slateHash)])
    .returns([ethereum.Value.fromUnsignedBigIntArray(proposalIds)])
}

export function mockSlateReverts(fund: Address, slateHash: Bytes): void {
  createMockedFunction(fund, "getFundedProposalSlate", SIG_SLATE)
    .withArgs([ethereum.Value.fromFixedBytes(slateHash)])
    .reverts()
}

/******************/
/*** AJNA token ***/
/******************/

export function createDelegateChangedEvent(
  token: Address,
  blockNumber: i32,
  logIndex: i32,
  delegator: Address,
  fromDelegate: Address,
  toDelegate: Address
): DelegateChanged {
  const event = changetype<DelegateChanged>(newMockEvent())
  placeEvent(event, token, blockNumber, logIndex)
  event.parameters = [
    addressParam("delegator", delegator),
    addressParam("fromDelegate", fromDelegate),
    addressParam("toDelegate", toDelegate)
  ]
  return event
}

export function createDelegateVotesChangedEvent(
  token: Address,
  blockNumber: i32,
  logIndex: i32,
  delegate: Address,
  previousBalance: BigInt,
  newBalance: BigInt
): DelegateVotesChanged {
  const event = changetype<DelegateVotesChanged>(newMockEvent())
  placeEvent(event, token, blockNumber, logIndex)
  event.parameters = [
    addressParam("delegate", delegate),
    uintParam("previousBalance", previousBalance),
    uintParam("newBalance", newBalance)
  ]
  return event
}

/********************/
/*** Burn wrapper ***/
/********************/

export function createWrapperTransferEvent(
  wrapper: Address,
  blockNumber: i32,
  logIndex: i32,
  from: Address,
  to: Address,
  value: BigInt
): Transfer {
  const event = changetype<Transfer>(newMockEvent())
  placeEvent(event, wrapper, blockNumber, logIndex)
  event.parameters = [addressParam("from", from), addressParam("to", to), uintParam("value", value)]
  return event
}
