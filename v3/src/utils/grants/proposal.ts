import { Address, BigInt, Bytes } from "@graphprotocol/graph-ts"

// A uint256 as the 32 big-endian bytes the contracts' ABI gives it.
export function uint256ToBytes(value: BigInt): Bytes {
  // a BigInt is little-endian, with one more byte for the sign when the top bit is set
  const littleEndian = changetype<Uint8Array>(value)
  const bytes = new Bytes(32)
  for (let i = 0; i < 32 && i < littleEndian.length; i++) {
    bytes[31 - i] = littleEndian[i]
  }
  return bytes
}

export function getProposalId(proposalId: BigInt): Bytes {
  return uint256ToBytes(proposalId)
}

export function getProposalParamsId(proposalId: Bytes, index: i32): Bytes {
  return proposalId.concat(Bytes.fromUTF8("|")).concat(Bytes.fromUTF8(index.toString()))
}

// selector, recipient and amount of transfer(address,uint256)
const TRANSFER_CALLDATA_LENGTH = 68

// The recipient and the amount of a proposal's call, which the fund accepts only as 68 bytes of
// transfer(address,uint256). They are cut out of the calldata and not ABI-decoded: the fund reads
// the recipient the same way, without requiring the 12 bytes above the address to be zero, and a
// strict decoder would refuse what the fund accepted.
export class ProposalTransfer {
  constructor(public recipient: Address, public tokensRequested: BigInt) {}
}

export function decodeProposalTransfer(calldata: Bytes): ProposalTransfer | null {
  if (calldata.length != TRANSFER_CALLDATA_LENGTH) return null

  const recipient = new Bytes(20)
  for (let i = 0; i < 20; i++) {
    recipient[i] = calldata[16 + i]
  }
  // the amount is big-endian in the calldata, and a BigInt is read from little-endian bytes
  const amount = new Bytes(32)
  for (let i = 0; i < 32; i++) {
    amount[i] = calldata[67 - i]
  }
  return new ProposalTransfer(Address.fromBytes(recipient), BigInt.fromUnsignedBytes(amount))
}
