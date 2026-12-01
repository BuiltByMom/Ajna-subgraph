import { afterEach, assert, clearStore, describe, test } from "matchstick-as/assembly/index"
import { Address } from "@graphprotocol/graph-ts"

import { handleDelegateChanged, handleDelegateVotesChanged } from "../src/mappings/ajna-token"
import { eventEntityId, testAddress, wad, wadOf } from "./utils/common"
import { createDelegateChangedEvent, createDelegateVotesChangedEvent } from "./utils/grant-fund-utils"
import { unset } from "./utils/replay"

// Like the grant fund's, these tests need a config that has a grant fund, and no particular one.

const TOKEN = testAddress(0x9001)
const HOLDER = testAddress(0x8001)
const DELEGATE = testAddress(0x8002)
const OTHER_DELEGATE = testAddress(0x8003)
const NOBODY = Address.zero()

describe("AJNA delegation", () => {
  afterEach(() => {
    clearStore()
  })

  test("an account's delegate follows its delegations", () => {
    const event = createDelegateChangedEvent(TOKEN, 100, 0, HOLDER, NOBODY, DELEGATE)
    handleDelegateChanged(event)

    assert.fieldEquals("DelegateChanged", eventEntityId(event), "delegator", HOLDER.toHexString())
    assert.fieldEquals("DelegateChanged", eventEntityId(event), "fromDelegate", NOBODY.toHexString())
    assert.fieldEquals("DelegateChanged", eventEntityId(event), "toDelegate", DELEGATE.toHexString())
    assert.fieldEquals("Account", HOLDER.toHexString(), "delegatedTo", DELEGATE.toHexString())
    // the delegate is an account too, so that the reference leads somewhere
    assert.fieldEquals("Account", DELEGATE.toHexString(), "tokensDelegated", "0")
    unset("Account", DELEGATE.toHexString(), "delegatedTo")
    assert.entityCount("Account", 2)

    handleDelegateChanged(createDelegateChangedEvent(TOKEN, 101, 0, HOLDER, DELEGATE, OTHER_DELEGATE))
    assert.fieldEquals("Account", HOLDER.toHexString(), "delegatedTo", OTHER_DELEGATE.toHexString())
    assert.entityCount("Account", 3)

    // an account that votes its own AJNA delegates to itself
    handleDelegateChanged(createDelegateChangedEvent(TOKEN, 102, 0, HOLDER, OTHER_DELEGATE, HOLDER))
    assert.fieldEquals("Account", HOLDER.toHexString(), "delegatedTo", HOLDER.toHexString())
    assert.entityCount("Account", 3)
    assert.entityCount("DelegateChanged", 3)
  })

  test("taking a delegation back leaves no delegate, and makes no account of the zero address", () => {
    handleDelegateChanged(createDelegateChangedEvent(TOKEN, 100, 0, HOLDER, NOBODY, DELEGATE))
    handleDelegateChanged(createDelegateChangedEvent(TOKEN, 101, 0, HOLDER, DELEGATE, NOBODY))

    unset("Account", HOLDER.toHexString(), "delegatedTo")
    assert.notInStore("Account", NOBODY.toHexString())
    assert.entityCount("Account", 2)
    assert.entityCount("DelegateChanged", 2)
  })

  test("the votes an account holds are the last balance the token reported", () => {
    const event = createDelegateVotesChangedEvent(TOKEN, 100, 0, DELEGATE, wad(0), wad(1500))
    handleDelegateVotesChanged(event)

    assert.fieldEquals("DelegateVotesChanged", eventEntityId(event), "delegate", DELEGATE.toHexString())
    assert.fieldEquals("DelegateVotesChanged", eventEntityId(event), "previousBalance", "0")
    assert.fieldEquals("DelegateVotesChanged", eventEntityId(event), "newBalance", "1500")
    assert.fieldEquals("Account", DELEGATE.toHexString(), "tokensDelegated", "1500")
    assert.fieldEquals("Account", DELEGATE.toHexString(), "rewardsClaimed", "0")
    assert.fieldEquals("Account", DELEGATE.toHexString(), "txCount", "0")

    // set to the new balance, not moved by the difference: an event the subgraph never saw
    // cannot leave the total off for good
    handleDelegateVotesChanged(createDelegateVotesChangedEvent(TOKEN, 101, 0, DELEGATE, wad(9000), wadOf("9000.25")))
    assert.fieldEquals("Account", DELEGATE.toHexString(), "tokensDelegated", "9000.25")
    handleDelegateVotesChanged(createDelegateVotesChangedEvent(TOKEN, 102, 0, DELEGATE, wadOf("9000.25"), wad(0)))
    assert.fieldEquals("Account", DELEGATE.toHexString(), "tokensDelegated", "0")
    assert.entityCount("DelegateVotesChanged", 3)
  })

  test("a delegate with five hundred delegators is written once, when it is first named", () => {
    for (let i = 0; i < 500; i++) {
      handleDelegateChanged(createDelegateChangedEvent(TOKEN, 100 + i, 0, testAddress(0xa000 + i), NOBODY, DELEGATE))
    }

    // each delegator holds its own pointer, and the delegate holds no list of them
    assert.entityCount("Account", 501)
    assert.fieldEquals("Account", testAddress(0xa000).toHexString(), "delegatedTo", DELEGATE.toHexString())
    assert.fieldEquals("Account", testAddress(0xa000 + 499).toHexString(), "delegatedTo", DELEGATE.toHexString())
    assert.fieldEquals("Account", DELEGATE.toHexString(), "tokensDelegated", "0")
  })
})
