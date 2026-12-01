import { Address } from "@graphprotocol/graph-ts"

import { Transfer as TransferEvent } from "../../generated/BurnWrappedAjna/BurnWrappedAjna"
import { BurnWrap } from "../../generated/schema"

import { ensureAccount } from "../utils/account"
import { eventId, wadToDecimal } from "../utils/convert"

// The wrapper mints its token only in depositFor, which burns the same amount of the account's
// AJNA. A mint is therefore a wrap, and other transfers of the wrapped token are not indexed.
export function handleTransfer(event: TransferEvent): void {
  if (!event.params.from.equals(Address.zero())) return

  ensureAccount(event.params.to)
  const burnWrap = new BurnWrap(eventId(event))
  burnWrap.account = event.params.to
  burnWrap.amount = wadToDecimal(event.params.value)
  burnWrap.blockNumber = event.block.number
  burnWrap.blockTimestamp = event.block.timestamp
  burnWrap.transactionHash = event.transaction.hash
  burnWrap.save()
}
