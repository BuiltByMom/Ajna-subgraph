import { afterEach, assert, clearStore, describe, test } from "matchstick-as/assembly/index"
import { Address, BigInt, Bytes } from "@graphprotocol/graph-ts"

import {
  handleDelegateRewardClaimed,
  handleDistributionPeriodStarted,
  handleFundTreasury,
  handleFundedSlateUpdated,
  handleProposalCreated,
  handleProposalExecuted,
  handleVoteCast
} from "../src/mappings/grant-fund"
import { getDistributionPeriodId } from "../src/utils/grants/distribution"
import { decodeProposalTransfer, getProposalId, getProposalParamsId, uint256ToBytes } from "../src/utils/grants/proposal"
import {
  fundingVoteCost,
  getDistributionPeriodVoteId,
  getFundingVoteId,
  getScreeningVoteId
} from "../src/utils/grants/vote"
import { eventEntityId, testAddress, wad, wadOf } from "./utils/common"
import {
  createDelegateRewardClaimedEvent,
  createDistributionPeriodStartedEvent,
  createFundTreasuryEvent,
  createFundedSlateUpdatedEvent,
  createProposalCreatedEvent,
  createProposalExecutedEvent,
  createVoteCastEvent,
  mockPeriodInfo,
  mockPeriodInfoReverts,
  mockScreeningVotingPower,
  mockScreeningVotingPowerReverts,
  mockSlate,
  mockSlateReverts,
  mockStageEnds,
  mockStageEndsRevert,
  mockTreasury,
  mockTreasuryReverts,
  mockVoterInfo,
  mockVoterInfoReverts,
  transferCalldata
} from "./utils/grant-fund-utils"
import { unset } from "./utils/replay"

// The grant fund's handlers take the fund from the event's address, so these tests need no
// particular config, only one that has a grant fund: without it the fund's types are not generated.
//
// A mocked read stays mocked for the rest of the file, so each test mocks what its own handlers
// read, and uses its own voters where a stale answer could pass for a fresh one.

const FUND = testAddress(0x9000)
const AJNA = testAddress(0x9001)
const VOTER = testAddress(0x8001)
const OTHER_VOTER = testAddress(0x8002)
const PROPOSER = testAddress(0x8003)
const RECIPIENT = testAddress(0x8004)
const OTHER_RECIPIENT = testAddress(0x8005)

// A period that starts at block 1000. The fund says where its stages end, and these tests give
// it lengths the mainnet fund does not have, so that a stage worked out from the constants shows.
const START = 1000
const SCREENING_LENGTH = 500
const FUNDING_LENGTH = 100
const PERIOD_LENGTH = 700
const SCREENING_END = START + SCREENING_LENGTH
const FUNDING_END = SCREENING_END + FUNDING_LENGTH
const END = START + PERIOD_LENGTH

const PROPOSAL_A = BigInt.fromString("11111111111111111111111111111111111111111111111111111111111111111111111111")
const PROPOSAL_B = BigInt.fromString("22222222222222222222222222222222222222222222222222222222222222222222222222")
// the largest uint256: as a BigInt it takes a 33rd byte for its sign
const PROPOSAL_MAX = BigInt.fromString("115792089237316195423570985008687907853269984665640564039457584007913129639935")

const SLATE = Bytes.fromHexString("0x" + "ab".repeat(32))
const OTHER_SLATE = Bytes.fromHexString("0x" + "cd".repeat(32))

function periodId(distributionId: i32): string {
  return getDistributionPeriodId(BigInt.fromI32(distributionId)).toHexString()
}

function proposalId(proposal: BigInt): string {
  return getProposalId(proposal).toHexString()
}

function periodVoteId(distributionId: i32, voter: Address): string {
  return getDistributionPeriodVoteId(getDistributionPeriodId(BigInt.fromI32(distributionId)), voter).toHexString()
}

function screeningVoteId(proposal: BigInt, voter: Address, distributionId: i32): string {
  return getScreeningVoteId(getProposalId(proposal), voter, getDistributionPeriodId(BigInt.fromI32(distributionId))).toHexString()
}

function fundingVoteId(proposal: BigInt, voter: Address, distributionId: i32): string {
  return getFundingVoteId(getProposalId(proposal), voter, getDistributionPeriodId(BigInt.fromI32(distributionId))).toHexString()
}

// starts period `distributionId` at `start`, with 3,000 AJNA set aside out of a treasury of 100,000
function startPeriod(distributionId: i32, start: i32): void {
  mockStageEnds(FUND, start, start + SCREENING_LENGTH, start + SCREENING_LENGTH + FUNDING_LENGTH)
  mockPeriodInfo(FUND, distributionId, wad(3000), BigInt.zero())
  mockTreasury(FUND, wad(97000))
  handleDistributionPeriodStarted(
    createDistributionPeriodStartedEvent(FUND, start, 0, distributionId, start, start + PERIOD_LENGTH)
  )
}

// a proposal of one transfer to RECIPIENT, made in `blockNumber`
function propose(proposal: BigInt, blockNumber: i32, tokens: i32): void {
  handleProposalCreated(
    createProposalCreatedEvent(FUND, blockNumber, 0, proposal, PROPOSER, [AJNA], [transferCalldata(RECIPIENT, wad(tokens))], END, "a proposal")
  )
}

function vote(blockNumber: i32, logIndex: i32, voter: Address, proposal: BigInt, support: i32, weight: BigInt): void {
  handleVoteCast(createVoteCastEvent(FUND, blockNumber, logIndex, voter, proposal, support, weight))
}

describe("grant fund: treasury and periods", () => {
  afterEach(() => {
    clearStore()
  })

  test("funding the treasury records the event and the balance it left", () => {
    const event = createFundTreasuryEvent(FUND, 900, 0, wad(100000), wad(100000))
    handleFundTreasury(event)

    assert.entityCount("GrantFund", 1)
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "100000")
    assert.fieldEquals("GrantFund", FUND.toHexString(), "totalDelegationRewardsClaimed", "0")
    unset("GrantFund", FUND.toHexString(), "distributionPeriod")
    assert.fieldEquals("FundTreasury", eventEntityId(event), "amount", "100000")
    assert.fieldEquals("FundTreasury", eventEntityId(event), "treasuryBalance", "100000")

    handleFundTreasury(createFundTreasuryEvent(FUND, 901, 0, wadOf("0.5"), wadOf("100000.5")))
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "100000.5")
    assert.entityCount("FundTreasury", 2)
  })

  test("a period is described by its event and by what the fund keeps for it", () => {
    handleFundTreasury(createFundTreasuryEvent(FUND, 900, 0, wad(100000), wad(100000)))
    mockStageEnds(FUND, START, SCREENING_END, FUNDING_END)
    mockPeriodInfo(FUND, 1, wad(3000), BigInt.zero())
    mockTreasury(FUND, wad(97000))
    const event = createDistributionPeriodStartedEvent(FUND, START, 0, 1, START, END)
    handleDistributionPeriodStarted(event)

    assert.entityCount("DistributionPeriod", 1)
    assert.fieldEquals("DistributionPeriod", periodId(1), "grantFund", FUND.toHexString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "distributionId", "1")
    assert.fieldEquals("DistributionPeriod", periodId(1), "startBlock", START.toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "screeningStageEndBlock", SCREENING_END.toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingStageEndBlock", FUNDING_END.toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "endBlock", END.toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundsAvailable", "3000")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "screeningVotesCast", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "delegationRewardsClaimed", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "totalTokensDistributed", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "updatedAtBlockNumber", START.toString())
    unset("DistributionPeriod", periodId(1), "topSlate")

    // the treasury is what starting the period left of it, and the fund points at the period
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "97000")
    assert.fieldEquals("GrantFund", FUND.toHexString(), "distributionPeriod", periodId(1))
    assert.fieldEquals("DistributionPeriodStarted", eventEntityId(event), "distribution", periodId(1))
    assert.fieldEquals("DistributionPeriodStarted", eventEntityId(event), "endBlock", END.toString())

    // the next period becomes the fund's latest, and the first stays as it was
    startPeriod(2, 2000)
    assert.fieldEquals("GrantFund", FUND.toHexString(), "distributionPeriod", periodId(2))
    assert.fieldEquals("DistributionPeriod", periodId(2), "screeningStageEndBlock", (2000 + SCREENING_LENGTH).toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "endBlock", END.toString())
    assert.entityCount("DistributionPeriod", 2)
  })

  test("a period whose fund cannot be read takes the mainnet stage lengths, and catches up at a funding vote", () => {
    handleFundTreasury(createFundTreasuryEvent(FUND, 900, 0, wad(100000), wad(100000)))
    mockStageEndsRevert(FUND, START)
    mockPeriodInfoReverts(FUND, 1)
    mockTreasuryReverts(FUND)
    handleDistributionPeriodStarted(createDistributionPeriodStartedEvent(FUND, START, 0, 1, START, START + 648000))

    assert.fieldEquals("DistributionPeriod", periodId(1), "screeningStageEndBlock", (START + 525600).toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingStageEndBlock", (START + 525600 + 72000).toString())
    unset("DistributionPeriod", periodId(1), "fundsAvailable")
    assert.fieldEquals("DistributionPeriod", periodId(1), "updatedAtBlockNumber", "0")
    // the treasury stays as the funding left it
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "100000")
    assert.fieldEquals("GrantFund", FUND.toHexString(), "distributionPeriod", periodId(1))

    // a screening vote reads nothing of the period, and a funding vote reads it
    const voter = testAddress(0x8101)
    propose(PROPOSAL_A, START + 1, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(10))
    vote(START + 2, 0, voter, PROPOSAL_A, 1, wad(1))
    unset("DistributionPeriod", periodId(1), "fundsAvailable")

    mockVoterInfo(FUND, 1, voter, wad(100), wad(96))
    mockPeriodInfo(FUND, 1, wad(3000), wad(2))
    vote(START + 525601, 0, voter, PROPOSAL_A, 1, wad(2))
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundsAvailable", "3000")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "2")
    assert.fieldEquals("DistributionPeriod", periodId(1), "updatedAtBlockNumber", (START + 525601).toString())
  })

  test("the treasury ends a block as the fund has it, whichever way its events came", () => {
    // funded, and then a period started in the same block: the start reads what the block left
    handleFundTreasury(createFundTreasuryEvent(FUND, START, 0, wad(100000), wad(100000)))
    startPeriod(1, START)
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "97000")

    // a period started, and then funded in the same block: the fund's answer for the block
    // already counts the funding, and the funding's own figure is that same balance
    mockStageEnds(FUND, 2000, 2500, 2600)
    mockPeriodInfo(FUND, 2, wad(2910), BigInt.zero())
    mockTreasury(FUND, wad(94140))
    handleDistributionPeriodStarted(createDistributionPeriodStartedEvent(FUND, 2000, 0, 2, 2000, 2700))
    handleFundTreasury(createFundTreasuryEvent(FUND, 2000, 1, wad(50), wad(94140)))
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "94140")
  })
})

describe("grant fund: proposals", () => {
  afterEach(() => {
    clearStore()
  })

  test("a proposal's transfers are cut out of its calldata", () => {
    startPeriod(1, START)
    const calldatas = [
      transferCalldata(RECIPIENT, wad(1200)),
      // the fund reads the recipient out of the last 20 bytes of its word and accepts anything above
      transferCalldata(OTHER_RECIPIENT, wadOf("300.25"), "ffffffffffffffffffffffff")
    ]
    const event = createProposalCreatedEvent(FUND, START + 5, 3, PROPOSAL_A, PROPOSER, [AJNA, AJNA], calldatas, END, "Fund the thing\nhttps://example.org/thing")
    handleProposalCreated(event)

    const id = proposalId(PROPOSAL_A)
    assert.entityCount("Proposal", 1)
    assert.fieldEquals("Proposal", id, "proposalId", PROPOSAL_A.toString())
    assert.fieldEquals("Proposal", id, "proposer", PROPOSER.toHexString())
    assert.fieldEquals("Proposal", id, "description", "Fund the thing\nhttps://example.org/thing")
    assert.fieldEquals("Proposal", id, "distribution", periodId(1))
    assert.fieldEquals("Proposal", id, "executed", "false")
    assert.fieldEquals("Proposal", id, "screeningVotesReceived", "0")
    assert.fieldEquals("Proposal", id, "fundingVotesReceived", "0")
    assert.fieldEquals("Proposal", id, "fundingVotesPositive", "0")
    assert.fieldEquals("Proposal", id, "fundingVotesNegative", "0")
    assert.fieldEquals("Proposal", id, "totalTokensRequested", "1500.25")

    const first = getProposalParamsId(getProposalId(PROPOSAL_A), 0).toHexString()
    const second = getProposalParamsId(getProposalId(PROPOSAL_A), 1).toHexString()
    assert.entityCount("ProposalParams", 2)
    assert.fieldEquals("ProposalParams", first, "proposal", id)
    assert.fieldEquals("ProposalParams", first, "index", "0")
    assert.fieldEquals("ProposalParams", first, "target", AJNA.toHexString())
    assert.fieldEquals("ProposalParams", first, "value", "0")
    assert.fieldEquals("ProposalParams", first, "calldata", calldatas[0].toHexString())
    assert.fieldEquals("ProposalParams", first, "recipient", RECIPIENT.toHexString())
    assert.fieldEquals("ProposalParams", first, "tokensRequested", "1200")
    assert.fieldEquals("ProposalParams", second, "index", "1")
    assert.fieldEquals("ProposalParams", second, "recipient", OTHER_RECIPIENT.toHexString())
    assert.fieldEquals("ProposalParams", second, "tokensRequested", "300.25")

    assert.fieldEquals("ProposalCreated", eventEntityId(event), "proposal", id)
    assert.fieldEquals("ProposalCreated", eventEntityId(event), "proposer", PROPOSER.toHexString())
    assert.fieldEquals("ProposalCreated", eventEntityId(event), "startBlock", (START + 5).toString())
    assert.fieldEquals("ProposalCreated", eventEntityId(event), "endBlock", END.toString())
    // the proposer is an account, with nothing delegated to it and nothing claimed
    assert.fieldEquals("Account", PROPOSER.toHexString(), "tokensDelegated", "0")
    assert.fieldEquals("Account", PROPOSER.toHexString(), "rewardsClaimed", "0")
    assert.fieldEquals("Account", PROPOSER.toHexString(), "txCount", "0")
  })

  test("a proposal belongs to the latest period started", () => {
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    startPeriod(2, 2000)
    propose(PROPOSAL_B, 2001, 100)

    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "distribution", periodId(1))
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "distribution", periodId(2))
  })

  test("a proposal made before any period is recorded as an event only", () => {
    const event = createProposalCreatedEvent(FUND, 500, 0, PROPOSAL_A, PROPOSER, [AJNA], [transferCalldata(RECIPIENT, wad(1))], 600, "too early")
    handleProposalCreated(event)

    assert.entityCount("ProposalCreated", 1)
    assert.entityCount("Proposal", 0)
    assert.entityCount("ProposalParams", 0)
  })

  test("a call that is not a transfer is stored as a transfer of nothing", () => {
    startPeriod(1, START)
    const calldatas = [Bytes.fromHexString("0xa9059cbb"), transferCalldata(RECIPIENT, wad(7)), Bytes.fromHexString("0x")]
    handleProposalCreated(createProposalCreatedEvent(FUND, START + 1, 0, PROPOSAL_A, PROPOSER, [AJNA, AJNA, AJNA], calldatas, END, "odd"))

    const short = getProposalParamsId(getProposalId(PROPOSAL_A), 0).toHexString()
    const empty = getProposalParamsId(getProposalId(PROPOSAL_A), 2).toHexString()
    assert.entityCount("ProposalParams", 3)
    assert.fieldEquals("ProposalParams", short, "recipient", Address.zero().toHexString())
    assert.fieldEquals("ProposalParams", short, "tokensRequested", "0")
    assert.fieldEquals("ProposalParams", short, "calldata", "0xa9059cbb")
    assert.fieldEquals("ProposalParams", empty, "tokensRequested", "0")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "totalTokensRequested", "7")
  })

  test("a proposal of three hundred transfers stores each", () => {
    startPeriod(1, START)
    const targets: Address[] = []
    const calldatas: Bytes[] = []
    for (let i = 0; i < 300; i++) {
      targets.push(AJNA)
      calldatas.push(transferCalldata(testAddress(0xa000 + i), wad(1)))
    }
    handleProposalCreated(createProposalCreatedEvent(FUND, START + 1, 0, PROPOSAL_A, PROPOSER, targets, calldatas, END, "many"))

    assert.entityCount("ProposalParams", 300)
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "totalTokensRequested", "300")
    const last = getProposalParamsId(getProposalId(PROPOSAL_A), 299).toHexString()
    assert.fieldEquals("ProposalParams", last, "recipient", testAddress(0xa000 + 299).toHexString())
    assert.fieldEquals("ProposalParams", last, "index", "299")
  })

  test("ids are the fund's numbers as bytes", () => {
    // a period's id is its number in four bytes, lowest first
    assert.stringEquals("0x01000000", periodId(1))
    assert.stringEquals("0x0b000000", periodId(11))
    assert.stringEquals("0x00010000", periodId(256))
    assert.stringEquals("0xffffff00", getDistributionPeriodId(BigInt.fromI32(16777215)).toHexString())
    // a number no period can have still gives four bytes
    assert.stringEquals("0xffffffff", getDistributionPeriodId(PROPOSAL_MAX).toHexString())

    // a proposal's id is its number as the 32 bytes the ABI gives it
    assert.stringEquals("0x" + "00".repeat(31) + "01", uint256ToBytes(BigInt.fromI32(1)).toHexString())
    assert.stringEquals("0x" + "00".repeat(30) + "0100", uint256ToBytes(BigInt.fromI32(256)).toHexString())
    assert.stringEquals("0x" + "ff".repeat(32), uint256ToBytes(PROPOSAL_MAX).toHexString())
    assert.stringEquals(
      "0x" + "80" + "00".repeat(31),
      uint256ToBytes(BigInt.fromString("57896044618658097711785492504343953926634992332820282019728792003956564819968")).toHexString()
    )

    const transfer = decodeProposalTransfer(transferCalldata(RECIPIENT, PROPOSAL_MAX, "ffffffffffffffffffffffff"))!
    assert.addressEquals(RECIPIENT, transfer.recipient)
    // compared as text: Matchstick's own comparison of integers does not take one this large
    assert.stringEquals(PROPOSAL_MAX.toString(), transfer.tokensRequested.toString())
    assert.assertTrue(decodeProposalTransfer(Bytes.fromHexString("0x" + "00".repeat(67))) == null)
    assert.assertTrue(decodeProposalTransfer(Bytes.fromHexString("0x" + "00".repeat(69))) == null)
  })
})

describe("grant fund: screening votes", () => {
  afterEach(() => {
    clearStore()
  })

  test("screening votes add up for the voter, the proposal and the period", () => {
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    propose(PROPOSAL_B, START + 2, 100)

    mockScreeningVotingPower(FUND, 1, VOTER, wad(50))
    mockScreeningVotingPower(FUND, 1, OTHER_VOTER, wad(20))
    const first = createVoteCastEvent(FUND, START + 10, 0, VOTER, PROPOSAL_A, 1, wad(10))
    handleVoteCast(first)
    vote(START + 10, 1, VOTER, PROPOSAL_A, 1, wad(5))
    vote(START + 11, 0, VOTER, PROPOSAL_B, 1, wadOf("7.5"))
    vote(START + 12, 0, OTHER_VOTER, PROPOSAL_A, 1, wad(20))

    assert.entityCount("VoteCast", 4)
    assert.entityCount("ScreeningVote", 3)
    assert.entityCount("FundingVote", 0)
    assert.entityCount("DistributionPeriodVote", 2)

    const votesOnA = screeningVoteId(PROPOSAL_A, VOTER, 1)
    assert.fieldEquals("ScreeningVote", votesOnA, "totalVotesCast", "15")
    assert.fieldEquals("ScreeningVote", votesOnA, "voter", VOTER.toHexString())
    assert.fieldEquals("ScreeningVote", votesOnA, "proposal", proposalId(PROPOSAL_A))
    assert.fieldEquals("ScreeningVote", votesOnA, "distribution", periodId(1))
    assert.fieldEquals("ScreeningVote", votesOnA, "distributionPeriodVote", periodVoteId(1, VOTER))
    assert.fieldEquals("ScreeningVote", screeningVoteId(PROPOSAL_B, VOTER, 1), "totalVotesCast", "7.5")

    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "voter", VOTER.toHexString())
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "distribution", periodId(1))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "screeningVotingPower", "50")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "screeningVotesCast", "22.5")
    // nothing of the funding stage yet, as in the fund
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "fundingVotingPower", "0")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "fundingRemainingVotingPower", "0")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "updatedAtBlockNumber", "0")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "hasClaimedReward", "false")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, OTHER_VOTER), "screeningVotesCast", "20")

    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "screeningVotesReceived", "35")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "screeningVotesReceived", "7.5")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesReceived", "0")
    // in whole votes, as every other count of them
    assert.fieldEquals("DistributionPeriod", periodId(1), "screeningVotesCast", "42.5")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "0")

    assert.fieldEquals("VoteCast", eventEntityId(first), "voter", VOTER.toHexString())
    assert.fieldEquals("VoteCast", eventEntityId(first), "proposal", proposalId(PROPOSAL_A))
    assert.fieldEquals("VoteCast", eventEntityId(first), "proposalId", PROPOSAL_A.toString())
    assert.fieldEquals("VoteCast", eventEntityId(first), "stage", "Screening")
    assert.fieldEquals("VoteCast", eventEntityId(first), "support", "1")
    assert.fieldEquals("VoteCast", eventEntityId(first), "weight", "10")
    assert.fieldEquals("VoteCast", eventEntityId(first), "reason", "")
    assert.fieldEquals("VoteCast", eventEntityId(first), "screeningVote", votesOnA)
    unset("VoteCast", eventEntityId(first), "fundingVote")
    assert.fieldEquals("Account", VOTER.toHexString(), "txCount", "0")

    // the power was fixed before the period began, and is not read again
    mockScreeningVotingPower(FUND, 1, VOTER, wad(99))
    vote(START + 13, 0, VOTER, PROPOSAL_B, 1, wad(1))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "screeningVotingPower", "50")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, VOTER), "screeningVotesCast", "23.5")
  })

  test("the last block of the screening stage takes screening votes, and the next one funding votes", () => {
    const voter = testAddress(0x8201)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(50))

    const last = createVoteCastEvent(FUND, SCREENING_END, 0, voter, PROPOSAL_A, 1, wad(4))
    handleVoteCast(last)
    assert.fieldEquals("VoteCast", eventEntityId(last), "stage", "Screening")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "screeningVotesReceived", "4")
    assert.entityCount("FundingVote", 0)

    mockVoterInfo(FUND, 1, voter, wad(2500), wad(2491))
    mockPeriodInfo(FUND, 1, wad(3000), wad(3))
    const next = createVoteCastEvent(FUND, SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, wad(3))
    handleVoteCast(next)
    assert.fieldEquals("VoteCast", eventEntityId(next), "stage", "Funding")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "screeningVotesReceived", "4")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesReceived", "3")
    assert.entityCount("ScreeningVote", 1)
    assert.entityCount("FundingVote", 1)
  })

  test("a screening voting power that could not be read is read at the voter's next vote", () => {
    const voter = testAddress(0x8202)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)

    mockScreeningVotingPowerReverts(FUND, 1, voter)
    vote(START + 10, 0, voter, PROPOSAL_A, 1, wad(4))
    unset("DistributionPeriodVote", periodVoteId(1, voter), "screeningVotingPower")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "screeningVotesCast", "4")

    mockScreeningVotingPower(FUND, 1, voter, wad(30))
    vote(START + 11, 0, voter, PROPOSAL_A, 1, wad(1))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "screeningVotingPower", "30")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "screeningVotesCast", "5")
  })

  test("a vote on a proposal the fund has no record of is recorded as an event only", () => {
    startPeriod(1, START)
    const event = createVoteCastEvent(FUND, START + 10, 0, VOTER, PROPOSAL_B, 1, wad(4))
    handleVoteCast(event)

    assert.entityCount("VoteCast", 1)
    assert.fieldEquals("VoteCast", eventEntityId(event), "weight", "4")
    assert.entityCount("DistributionPeriodVote", 0)
    assert.entityCount("ScreeningVote", 0)
    assert.fieldEquals("DistributionPeriod", periodId(1), "screeningVotesCast", "0")
  })
})

describe("grant fund: funding votes", () => {
  afterEach(() => {
    clearStore()
  })

  test("funding votes cost their square, and more votes on the same proposal cost the difference", () => {
    const voter = testAddress(0x8301)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    propose(PROPOSAL_B, START + 2, 100)

    // 100 votes held give 10,000 of funding voting power; three votes for A cost nine of it
    mockScreeningVotingPower(FUND, 1, voter, wad(100))
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9991))
    mockPeriodInfo(FUND, 1, wad(3000), wad(3))
    const first = createVoteCastEvent(FUND, SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, wad(3))
    handleVoteCast(first)

    const votesOnA = fundingVoteId(PROPOSAL_A, voter, 1)
    assert.entityCount("FundingVote", 1)
    assert.fieldEquals("FundingVote", votesOnA, "totalVotesCast", "3")
    assert.fieldEquals("FundingVote", votesOnA, "totalVotesCastWad", wad(3).toString())
    assert.fieldEquals("FundingVote", votesOnA, "votingPowerUsed", "9")
    assert.fieldEquals("FundingVote", votesOnA, "voter", voter.toHexString())
    assert.fieldEquals("FundingVote", votesOnA, "proposal", proposalId(PROPOSAL_A))
    assert.fieldEquals("FundingVote", votesOnA, "distribution", periodId(1))
    assert.fieldEquals("FundingVote", votesOnA, "distributionPeriodVote", periodVoteId(1, voter))
    assert.fieldEquals("VoteCast", eventEntityId(first), "stage", "Funding")
    assert.fieldEquals("VoteCast", eventEntityId(first), "fundingVote", votesOnA)
    unset("VoteCast", eventEntityId(first), "screeningVote")

    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "screeningVotingPower", "100")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "screeningVotesCast", "0")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingVotingPower", "10000")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "9991")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "updatedAtBlockNumber", (SCREENING_END + 1).toString())
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesReceived", "3")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesPositive", "3")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesNegative", "0")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "screeningVotesReceived", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "9")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsedWad", wad(9).toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "3")
    assert.fieldEquals("DistributionPeriod", periodId(1), "screeningVotesCast", "0")

    // two more votes for A make five, which cost 25: 16 more, not four
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9975))
    mockPeriodInfo(FUND, 1, wad(3000), wad(5))
    vote(SCREENING_END + 2, 0, voter, PROPOSAL_A, 1, wad(2))
    assert.entityCount("FundingVote", 1)
    assert.fieldEquals("FundingVote", votesOnA, "totalVotesCast", "5")
    assert.fieldEquals("FundingVote", votesOnA, "votingPowerUsed", "25")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "9975")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesReceived", "5")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "25")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "5")

    // four votes against B cost 16, and count against it
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9959))
    const against = createVoteCastEvent(FUND, SCREENING_END + 3, 0, voter, PROPOSAL_B, 0, wad(4))
    handleVoteCast(against)
    const votesOnB = fundingVoteId(PROPOSAL_B, voter, 1)
    assert.entityCount("FundingVote", 2)
    assert.fieldEquals("FundingVote", votesOnB, "totalVotesCast", "-4")
    assert.fieldEquals("FundingVote", votesOnB, "totalVotesCastWad", "-" + wad(4).toString())
    assert.fieldEquals("FundingVote", votesOnB, "votingPowerUsed", "16")
    assert.fieldEquals("VoteCast", eventEntityId(against), "support", "0")
    assert.fieldEquals("VoteCast", eventEntityId(against), "weight", "4")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "fundingVotesReceived", "-4")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "fundingVotesNegative", "-4")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "fundingVotesPositive", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "41")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "9959")

    // two more against B make six against: 36, which is 20 more
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9939))
    vote(SCREENING_END + 4, 0, voter, PROPOSAL_B, 0, wad(2))
    assert.fieldEquals("FundingVote", votesOnB, "totalVotesCast", "-6")
    assert.fieldEquals("FundingVote", votesOnB, "votingPowerUsed", "36")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "fundingVotesNegative", "-6")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "61")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsedWad", wad(61).toString())
  })

  test("the power two voters spend adds up in the period", () => {
    const voter = testAddress(0x8302)
    const other = testAddress(0x8303)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    mockPeriodInfo(FUND, 1, wad(3000), wad(3))

    mockScreeningVotingPower(FUND, 1, voter, wad(10))
    mockVoterInfo(FUND, 1, voter, wad(100), wad(91))
    vote(SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, wad(3))
    mockScreeningVotingPower(FUND, 1, other, wad(20))
    mockVoterInfo(FUND, 1, other, wad(400), wad(300))
    vote(SCREENING_END + 1, 1, other, PROPOSAL_A, 0, wad(10))

    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "109")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesReceived", "-7")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesPositive", "3")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesNegative", "-10")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, other), "fundingVotingPower", "400")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, other), "fundingRemainingVotingPower", "300")
  })

  test("funding voting power is read once a block, as the block left it", () => {
    const voter = testAddress(0x8304)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    propose(PROPOSAL_B, START + 2, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(100))

    // two votes in one block: the fund answers for the end of the block at the first of them
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9975))
    mockPeriodInfo(FUND, 1, wad(3000), wad(5))
    vote(SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, wad(3))
    // an answer that changed between two events of one block would be a different block's
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(1))
    mockPeriodInfo(FUND, 1, wad(3000), wad(77))
    vote(SCREENING_END + 1, 1, voter, PROPOSAL_B, 1, wad(4))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "9975")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "5")
    // what the events themselves say is counted for each
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "25")

    vote(SCREENING_END + 2, 0, voter, PROPOSAL_B, 1, wad(1))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "1")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "updatedAtBlockNumber", (SCREENING_END + 2).toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "77")
  })

  test("a voter the fund cannot be read for keeps what was read before, and the vote still counts", () => {
    const voter = testAddress(0x8305)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(100))
    mockPeriodInfo(FUND, 1, wad(3000), wad(3))

    mockVoterInfoReverts(FUND, 1, voter)
    vote(SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, wad(3))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingVotingPower", "0")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "updatedAtBlockNumber", "0")
    assert.fieldEquals("FundingVote", fundingVoteId(PROPOSAL_A, voter, 1), "votingPowerUsed", "9")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "fundingVotesReceived", "3")

    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9984))
    mockPeriodInfoReverts(FUND, 1)
    vote(SCREENING_END + 2, 0, voter, PROPOSAL_A, 1, wad(1))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingVotingPower", "10000")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "9984")
    // the period could not be read in this block, and keeps what the last block left
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerCast", "3")
    assert.fieldEquals("DistributionPeriod", periodId(1), "updatedAtBlockNumber", (SCREENING_END + 1).toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "16")
  })

  test("voting power longer than a BigDecimal keeps is rounded there, and exact where it is added up", () => {
    // every AJNA there is, voted by one account: 2,000,000,000 votes, and their square in power
    const voter = testAddress(0x8306)
    const votes = BigInt.fromString("1999999999123456789012345678")
    const cost = "3999999996493827156817710712728547481"
    const power = BigInt.fromString("4000000000000000000000000000000000000")
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(2000000000))
    mockVoterInfo(FUND, 1, voter, power, power.minus(BigInt.fromString(cost)))
    vote(SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, votes)

    const votesOnA = fundingVoteId(PROPOSAL_A, voter, 1)
    assert.fieldEquals("FundingVote", votesOnA, "totalVotesCastWad", votes.toString())
    assert.fieldEquals("FundingVote", votesOnA, "totalVotesCast", "1999999999.123456789012345678")
    // 37 digits, of which 34 are kept, the last of them rounded
    assert.fieldEquals("FundingVote", votesOnA, "votingPowerUsed", "3999999996493827156.817710712728547")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "3999999996493827156.817710712728547")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsedWad", cost)
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingVotingPower", "4000000000000000000")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "fundingRemainingVotingPower", "3506172843.182289287271452519")

    // a second voter's power is added to the exact figure, not to the rounded one
    const other = testAddress(0x8307)
    mockScreeningVotingPower(FUND, 1, other, wad(1))
    mockVoterInfo(FUND, 1, other, wad(1), BigInt.zero())
    vote(SCREENING_END + 2, 0, other, PROPOSAL_A, 0, wad(1))
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsedWad", "3999999996493827157817710712728547481")
    assert.fieldEquals("DistributionPeriod", periodId(1), "fundingVotePowerUsed", "3999999996493827157.817710712728547")
  })

  test("the cost of funding votes is rounded as the fund rounds it", () => {
    // whole votes
    assert.bigIntEquals(wad(9), fundingVoteCost(wad(3)))
    assert.bigIntEquals(wad(9), fundingVoteCost(wad(3).neg()))
    assert.bigIntEquals(wadOf("2.25"), fundingVoteCost(wadOf("1.5")))
    // the square of a fraction of a vote, to the nearest 1e-18 with a half rounded up
    assert.bigIntEquals(BigInt.zero(), fundingVoteCost(BigInt.fromString("707106781")))
    assert.bigIntEquals(BigInt.fromI32(1), fundingVoteCost(BigInt.fromString("707106782")))
    assert.bigIntEquals(BigInt.fromI32(1), fundingVoteCost(BigInt.fromString("1000000000")))
    // every AJNA there is, squared: more digits than a BigDecimal keeps, and exact as an integer
    assert.bigIntEquals(
      BigInt.fromString("4000000000000000000000000000000000000"),
      fundingVoteCost(BigInt.fromString("2000000000000000000000000000"))
    )
  })
})

describe("grant fund: slates, execution and rewards", () => {
  afterEach(() => {
    clearStore()
  })

  test("a slate holds the proposals the fund lists for it, and the latest leads", () => {
    const voter = testAddress(0x8401)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    propose(PROPOSAL_B, START + 2, 250)
    mockScreeningVotingPower(FUND, 1, voter, wad(100))
    mockVoterInfo(FUND, 1, voter, wad(10000), wad(9975))
    vote(SCREENING_END + 1, 0, voter, PROPOSAL_A, 1, wad(3))
    vote(SCREENING_END + 1, 1, voter, PROPOSAL_B, 1, wad(4))

    mockSlate(FUND, SLATE, [PROPOSAL_A])
    const event = createFundedSlateUpdatedEvent(FUND, FUNDING_END + 1, 0, 1, SLATE)
    handleFundedSlateUpdated(event)

    assert.entityCount("FundedSlate", 1)
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "distribution", periodId(1))
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "proposals", "[" + proposalId(PROPOSAL_A) + "]")
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "totalTokensRequested", "100")
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "totalFundingVotesReceived", "3")
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "updateBlock", (FUNDING_END + 1).toString())
    assert.fieldEquals("DistributionPeriod", periodId(1), "topSlate", SLATE.toHexString())
    assert.fieldEquals("FundedSlateUpdated", eventEntityId(event), "distribution", periodId(1))
    assert.fieldEquals("FundedSlateUpdated", eventEntityId(event), "fundedSlate", SLATE.toHexString())

    // a better slate takes its place, and the first is kept as submitted
    mockSlate(FUND, OTHER_SLATE, [PROPOSAL_B, PROPOSAL_A])
    handleFundedSlateUpdated(createFundedSlateUpdatedEvent(FUND, FUNDING_END + 2, 0, 1, OTHER_SLATE))
    assert.entityCount("FundedSlate", 2)
    assert.fieldEquals(
      "FundedSlate",
      OTHER_SLATE.toHexString(),
      "proposals",
      "[" + proposalId(PROPOSAL_B) + ", " + proposalId(PROPOSAL_A) + "]"
    )
    assert.fieldEquals("FundedSlate", OTHER_SLATE.toHexString(), "totalTokensRequested", "350")
    assert.fieldEquals("FundedSlate", OTHER_SLATE.toHexString(), "totalFundingVotesReceived", "7")
    assert.fieldEquals("DistributionPeriod", periodId(1), "topSlate", OTHER_SLATE.toHexString())
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "totalTokensRequested", "100")
  })

  test("a slate the fund cannot be read for is stored empty, and one that names an unknown proposal without it", () => {
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)

    mockSlateReverts(FUND, SLATE)
    handleFundedSlateUpdated(createFundedSlateUpdatedEvent(FUND, FUNDING_END + 1, 0, 1, SLATE))
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "proposals", "[]")
    assert.fieldEquals("FundedSlate", SLATE.toHexString(), "totalTokensRequested", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "topSlate", SLATE.toHexString())

    mockSlate(FUND, OTHER_SLATE, [PROPOSAL_B, PROPOSAL_A])
    handleFundedSlateUpdated(createFundedSlateUpdatedEvent(FUND, FUNDING_END + 2, 0, 1, OTHER_SLATE))
    assert.fieldEquals("FundedSlate", OTHER_SLATE.toHexString(), "proposals", "[" + proposalId(PROPOSAL_A) + "]")

    // a slate for a period the fund has no record of is stored, and nothing else changes
    const stray = Bytes.fromHexString("0x" + "ef".repeat(32))
    mockSlate(FUND, stray, [PROPOSAL_A])
    handleFundedSlateUpdated(createFundedSlateUpdatedEvent(FUND, FUNDING_END + 3, 0, 9, stray))
    assert.entityCount("FundedSlate", 3)
    assert.entityCount("DistributionPeriod", 1)
    assert.fieldEquals("DistributionPeriod", periodId(1), "topSlate", OTHER_SLATE.toHexString())
  })

  test("an executed proposal adds what it asked for to its period, once", () => {
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    propose(PROPOSAL_B, START + 2, 250)
    startPeriod(2, 2000)

    const event = createProposalExecutedEvent(FUND, 2010, 0, PROPOSAL_B)
    handleProposalExecuted(event)
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_B), "executed", "true")
    assert.fieldEquals("Proposal", proposalId(PROPOSAL_A), "executed", "false")
    assert.fieldEquals("ProposalExecuted", eventEntityId(event), "proposal", proposalId(PROPOSAL_B))
    assert.fieldEquals("ProposalExecuted", eventEntityId(event), "proposalId", PROPOSAL_B.toString())
    // counted in the proposal's own period, not the one that is current
    assert.fieldEquals("DistributionPeriod", periodId(1), "totalTokensDistributed", "250")
    assert.fieldEquals("DistributionPeriod", periodId(2), "totalTokensDistributed", "0")
    // an execution moves AJNA the period had already set aside
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "97000")

    handleProposalExecuted(createProposalExecutedEvent(FUND, 2011, 0, PROPOSAL_B))
    assert.fieldEquals("DistributionPeriod", periodId(1), "totalTokensDistributed", "250")
    assert.entityCount("ProposalExecuted", 2)

    handleProposalExecuted(createProposalExecutedEvent(FUND, 2012, 0, PROPOSAL_A))
    assert.fieldEquals("DistributionPeriod", periodId(1), "totalTokensDistributed", "350")

    // an execution of a proposal the fund has no record of is an event and nothing more
    handleProposalExecuted(createProposalExecutedEvent(FUND, 2013, 0, PROPOSAL_MAX))
    assert.entityCount("ProposalExecuted", 4)
    assert.entityCount("Proposal", 2)
  })

  test("a reward is claimed for the period it names, and leaves the treasury alone", () => {
    const voter = testAddress(0x8402)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(100))
    vote(START + 10, 0, voter, PROPOSAL_A, 1, wad(4))
    // the claim is made once the next period is under way
    startPeriod(2, 2000)

    const event = createDelegateRewardClaimedEvent(FUND, 2010, 0, voter, 1, wadOf("12.5"))
    handleDelegateRewardClaimed(event)

    assert.fieldEquals("DelegateRewardClaimed", eventEntityId(event), "delegatee", voter.toHexString())
    assert.fieldEquals("DelegateRewardClaimed", eventEntityId(event), "distribution", periodId(1))
    assert.fieldEquals("DelegateRewardClaimed", eventEntityId(event), "rewardClaimed", "12.5")
    assert.fieldEquals("DistributionPeriod", periodId(1), "delegationRewardsClaimed", "12.5")
    assert.fieldEquals("DistributionPeriod", periodId(2), "delegationRewardsClaimed", "0")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "hasClaimedReward", "true")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "rewardClaimed", "12.5")
    assert.fieldEquals("Account", voter.toHexString(), "rewardsClaimed", "12.5")
    assert.fieldEquals("GrantFund", FUND.toHexString(), "totalDelegationRewardsClaimed", "12.5")
    // the reward comes out of what period 1 set aside, not out of the treasury
    assert.fieldEquals("GrantFund", FUND.toHexString(), "treasury", "97000")

    // a second voter's claim adds to the totals
    const other = testAddress(0x8403)
    handleDelegateRewardClaimed(createDelegateRewardClaimedEvent(FUND, 2011, 0, other, 1, wad(1)))
    assert.fieldEquals("DistributionPeriod", periodId(1), "delegationRewardsClaimed", "13.5")
    assert.fieldEquals("GrantFund", FUND.toHexString(), "totalDelegationRewardsClaimed", "13.5")
    assert.fieldEquals("Account", other.toHexString(), "rewardsClaimed", "1")
    // the fund has no record of that voter's votes, so there is no record to mark
    assert.entityCount("DistributionPeriodVote", 1)
  })

  test("a claim of nothing still marks the voter as having claimed", () => {
    const voter = testAddress(0x8404)
    startPeriod(1, START)
    propose(PROPOSAL_A, START + 1, 100)
    mockScreeningVotingPower(FUND, 1, voter, wad(100))
    // a voter who voted in the screening stage only earns nothing, and may still claim
    vote(START + 10, 0, voter, PROPOSAL_A, 1, wad(4))

    handleDelegateRewardClaimed(createDelegateRewardClaimedEvent(FUND, END + 1, 0, voter, 1, BigInt.zero()))
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "hasClaimedReward", "true")
    assert.fieldEquals("DistributionPeriodVote", periodVoteId(1, voter), "rewardClaimed", "0")
    assert.fieldEquals("DistributionPeriod", periodId(1), "delegationRewardsClaimed", "0")

    // a claim for a period the fund has no record of is an event, and counts for the account
    handleDelegateRewardClaimed(createDelegateRewardClaimedEvent(FUND, END + 2, 0, voter, 7, wad(2)))
    assert.entityCount("DelegateRewardClaimed", 2)
    assert.entityCount("DistributionPeriod", 1)
    assert.fieldEquals("Account", voter.toHexString(), "rewardsClaimed", "2")
  })
})
