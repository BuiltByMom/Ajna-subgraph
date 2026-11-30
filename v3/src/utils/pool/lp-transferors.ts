import { Address, Bytes, store } from "@graphprotocol/graph-ts"

import { LPTransferor } from "../../../generated/schema"

export function getLPTransferorId(poolId: Bytes, lender: Bytes, transferor: Bytes): Bytes {
  const separator = Bytes.fromUTF8("|")
  return poolId.concat(separator).concat(lender).concat(separator).concat(transferor)
}

// One call approves or revokes a list of transferors. An LPTransferor exists while its transferor
// is approved.
//
// The pool puts no limit on how many a lender approves, so each is its own small entity and a
// call costs the subgraph in proportion to the addresses it names. A list kept on one entity
// would be read and written whole for every call, however little the call changed.
export function setLPTransferors(poolId: Bytes, lender: Bytes, transferors: Address[], approved: boolean): void {
  for (let i = 0; i < transferors.length; i++) {
    const id = getLPTransferorId(poolId, lender, transferors[i])
    const exists = LPTransferor.load(id) != null
    if (approved && !exists) {
      const lpTransferor = new LPTransferor(id)
      lpTransferor.pool = poolId
      lpTransferor.lender = lender
      lpTransferor.transferor = transferors[i]
      lpTransferor.save()
    } else if (!approved && exists) {
      store.remove("LPTransferor", id.toHexString())
    }
  }
}
