import { Address } from "@graphprotocol/graph-ts"

import {
  DelegateChanged as DelegateChangedEvent,
  DelegateVotesChanged as DelegateVotesChangedEvent
} from "../../generated/AjnaToken/AjnaToken"
import { DelegateChanged, DelegateVotesChanged } from "../../generated/schema"

import { ensureAccount, loadOrCreateAccount } from "../utils/account"
import { eventId, wadToDecimal } from "../utils/convert"

// The AJNA token's delegation, which is where grant fund voting power comes from. Its transfers
// and approvals are not indexed.

export function handleDelegateChanged(event: DelegateChangedEvent): void {
  const changed = new DelegateChanged(eventId(event))
  changed.delegator = event.params.delegator
  changed.fromDelegate = event.params.fromDelegate
  changed.toDelegate = event.params.toDelegate
  changed.blockNumber = event.block.number
  changed.blockTimestamp = event.block.timestamp
  changed.transactionHash = event.transaction.hash
  changed.save()

  // Whoever delegates to an account is found through this one field (Account.delegatedFrom is
  // derived from it), so a delegate with any number of delegators costs nothing more to update.
  const delegator = loadOrCreateAccount(event.params.delegator)
  if (event.params.toDelegate.equals(Address.zero())) {
    delegator.delegatedTo = null
  } else {
    ensureAccount(event.params.toDelegate)
    delegator.delegatedTo = event.params.toDelegate
  }
  delegator.save()
}

export function handleDelegateVotesChanged(event: DelegateVotesChangedEvent): void {
  const changed = new DelegateVotesChanged(eventId(event))
  changed.delegate = event.params.delegate
  changed.previousBalance = wadToDecimal(event.params.previousBalance)
  changed.newBalance = wadToDecimal(event.params.newBalance)
  changed.blockNumber = event.block.number
  changed.blockTimestamp = event.block.timestamp
  changed.transactionHash = event.transaction.hash
  changed.save()

  const delegate = loadOrCreateAccount(event.params.delegate)
  delegate.tokensDelegated = changed.newBalance
  delegate.save()
}
