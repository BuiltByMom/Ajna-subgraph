import { assert, newMockEvent } from "matchstick-as"

import {
  DelegateRewardClaimed,
  DistributionPeriodStarted,
  FundTreasury,
  FundedSlateUpdated,
  ProposalCreated,
  ProposalExecuted,
  VoteCast
} from "../../generated/GrantFund/GrantFund"
import {
  handleDelegateRewardClaimed,
  handleDistributionPeriodStarted,
  handleFundTreasury,
  handleFundedSlateUpdated,
  handleProposalCreated,
  handleProposalExecuted,
  handleVoteCast
} from "../../src/mappings/grant-fund"
import { A, AA, BA, F, P, S, SA, U, UA, place, unset } from "./replay"

// What a recording of a grant fund's history is written in (integration/record-grants.js): one
// call for each event, which places the event where the chain emitted it and hands it to its
// handler, and one call for each entity, which checks its fields against the chain.
//
// Every event function starts with where the event was emitted: the fund, the block, its
// timestamp, the transaction hash and the log index. Numbers the contracts keep in 256 bits are
// passed as decimal text.

export function fundTreasury(fund: string, block: i32, timestamp: string, tx: string, logIndex: i32, amount: string, treasuryBalance: string): void {
  const event = changetype<FundTreasury>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [P("amount", U(amount)), P("treasuryBalance", U(treasuryBalance))])
  handleFundTreasury(event)
}

export function periodStarted(fund: string, block: i32, timestamp: string, tx: string, logIndex: i32, distributionId: string, startBlock: string, endBlock: string): void {
  const event = changetype<DistributionPeriodStarted>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [
    P("distributionId", U(distributionId)),
    P("startBlock", U(startBlock)),
    P("endBlock", U(endBlock))
  ])
  handleDistributionPeriodStarted(event)
}

export function proposalCreated(
  fund: string,
  block: i32,
  timestamp: string,
  tx: string,
  logIndex: i32,
  proposalId: string,
  proposer: string,
  targets: string[],
  values: string[],
  signatures: string[],
  calldatas: string[],
  startBlock: string,
  endBlock: string,
  description: string
): void {
  const event = changetype<ProposalCreated>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [
    P("proposalId", U(proposalId)),
    P("proposer", A(proposer)),
    P("targets", AA(targets)),
    P("values", UA(values)),
    P("signatures", SA(signatures)),
    P("calldatas", BA(calldatas)),
    P("startBlock", U(startBlock)),
    P("endBlock", U(endBlock)),
    P("description", S(description))
  ])
  handleProposalCreated(event)
}

export function voteCast(
  fund: string,
  block: i32,
  timestamp: string,
  tx: string,
  logIndex: i32,
  voter: string,
  proposalId: string,
  support: i32,
  weight: string,
  reason: string
): void {
  const event = changetype<VoteCast>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [
    P("voter", A(voter)),
    P("proposalId", U(proposalId)),
    P("support", U(support.toString())),
    P("weight", U(weight)),
    P("reason", S(reason))
  ])
  handleVoteCast(event)
}

export function slateUpdated(fund: string, block: i32, timestamp: string, tx: string, logIndex: i32, distributionId: string, slateHash: string): void {
  const event = changetype<FundedSlateUpdated>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [P("distributionId", U(distributionId)), P("fundedSlateHash", F(slateHash))])
  handleFundedSlateUpdated(event)
}

export function proposalExecuted(fund: string, block: i32, timestamp: string, tx: string, logIndex: i32, proposalId: string): void {
  const event = changetype<ProposalExecuted>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [P("proposalId", U(proposalId))])
  handleProposalExecuted(event)
}

export function rewardClaimed(
  fund: string,
  block: i32,
  timestamp: string,
  tx: string,
  logIndex: i32,
  delegatee: string,
  distributionId: string,
  reward: string
): void {
  const event = changetype<DelegateRewardClaimed>(newMockEvent())
  place(event, fund, block, timestamp, tx, logIndex, [
    P("delegateeAddress", A(delegatee)),
    P("distributionId", U(distributionId)),
    P("rewardClaimed", U(reward))
  ])
  handleDelegateRewardClaimed(event)
}

// in place of a value: the field must hold nothing
export const UNSET = "<unset>"
// in place of a value: nothing is expected of the field for this entity
export const SKIP = "<skip>"

// One entity's fields against what the chain says they hold: values[i] is the value of fields[i].
export function check(entityType: string, id: string, fields: string[], values: string[]): void {
  assert.assertTrue(fields.length == values.length, entityType + " " + id + ": a value for each field")
  for (let i = 0; i < fields.length; i++) {
    if (values[i] == SKIP) continue
    if (values[i] == UNSET) {
      unset(entityType, id, fields[i])
    } else {
      assert.fieldEquals(entityType, id, fields[i], values[i])
    }
  }
}
