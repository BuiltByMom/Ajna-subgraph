import { afterEach, assert, clearStore, describe, test } from "matchstick-as/assembly/index"
import { Address } from "@graphprotocol/graph-ts"

import { handleTransfer } from "../src/mappings/burn-wrapped-ajna"
import { eventEntityId, testAddress, wad, wadOf } from "./utils/common"
import { createWrapperTransferEvent } from "./utils/grant-fund-utils"

// Like the grant fund's, these tests need a config that has a grant fund, and no particular one.

const WRAPPER = testAddress(0x9002)
const HOLDER = testAddress(0x8001)
const OTHER_HOLDER = testAddress(0x8002)
const NOBODY = Address.zero()

describe("burn wrapper", () => {
  afterEach(() => {
    clearStore()
  })

  test("a mint of the wrapped token is a wrap by the account that received it", () => {
    const event = createWrapperTransferEvent(WRAPPER, 100, 0, NOBODY, HOLDER, wadOf("1234.5"))
    handleTransfer(event)

    assert.entityCount("BurnWrap", 1)
    assert.fieldEquals("BurnWrap", eventEntityId(event), "account", HOLDER.toHexString())
    assert.fieldEquals("BurnWrap", eventEntityId(event), "amount", "1234.5")
    assert.fieldEquals("BurnWrap", eventEntityId(event), "blockNumber", "100")
    assert.fieldEquals("Account", HOLDER.toHexString(), "txCount", "0")
    assert.notInStore("Account", NOBODY.toHexString())

    // two wraps in one transaction are two records
    handleTransfer(createWrapperTransferEvent(WRAPPER, 100, 1, NOBODY, HOLDER, wad(1)))
    assert.entityCount("BurnWrap", 2)
  })

  test("a transfer or a burn of the wrapped token is not a wrap", () => {
    handleTransfer(createWrapperTransferEvent(WRAPPER, 100, 0, HOLDER, OTHER_HOLDER, wad(5)))
    handleTransfer(createWrapperTransferEvent(WRAPPER, 101, 0, HOLDER, NOBODY, wad(5)))

    assert.entityCount("BurnWrap", 0)
    assert.entityCount("Account", 0)
  })
})
