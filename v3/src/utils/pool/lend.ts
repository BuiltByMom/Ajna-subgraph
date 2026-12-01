import { Address, BigInt, Bytes, ethereum, log, store } from "@graphprotocol/graph-ts"

import { Bucket, Lend, Pool } from "../../../generated/schema"
import { ERC20Pool } from "../../../generated/templates/ERC20Pool/ERC20Pool"
import { PoolInfoUtils } from "../../../generated/templates/ERC20Pool/PoolInfoUtils"

import { ensureAccount } from "../account"
import { ONE_WAD_BI, ZERO_BI } from "../constants"
import { wadToDecimal } from "../convert"
import { poolDeployment } from "../deployments"

export function getLendId(bucketId: Bytes, lender: Bytes): Bytes {
  return bucketId.concat(Bytes.fromUTF8("|")).concat(lender)
}

// What a pool holds for a lender in a bucket besides the LP itself, as PoolInfoUtils.lenderPosition
// reports it. All but `marked` are WADs.
class LenderPosition {
  constructor(
    public marked: boolean,
    public liveLp: BigInt,
    public liveWorth: BigInt,
    public fundedWorth: BigInt
  ) {}
}

// The same from the pool's own getters, for a block in which the reader cannot be read. It follows
// PoolInfoUtils.lenderPosition in everything but the worth of the LP still in the bucket, which
// is taken at the exchange rate the pool reports. The pool rounds that rate up and the product is
// rounded down here, so the worth can be above the reader's in its last digits.
//
// Null if the pool does not answer either.
function lenderPositionFromPool(pool: ERC20Pool, index: BigInt, lender: Address, lp: BigInt): LenderPosition | null {
  const exitCall = pool.try_lenderExit(index, lender)
  if (exitCall.reverted) return null
  const marked = exitCall.value.getMarked_()
  const queueStart = exitCall.value.getQueueStart_()
  const queueHead = exitCall.value.getQueueHead_()
  const fundedWorth = exitCall.value.getClaimableWorth_()

  // the queue has funded the lender's place from its start up to the head of the queue
  let liveLp = lp
  if (marked && queueHead.gt(queueStart)) {
    const fundedLp = queueHead.minus(queueStart)
    liveLp = fundedLp.lt(lp) ? lp.minus(fundedLp) : ZERO_BI
  }
  if (liveLp.equals(ZERO_BI)) return new LenderPosition(marked, liveLp, ZERO_BI, fundedWorth)

  // the bucket's LP, collateral and deposit
  const bucketCall = pool.try_bucketInfo(index)
  const rateCall = pool.try_bucketExchangeRate(index)
  if (bucketCall.reverted || rateCall.reverted) return null
  // LP in a bucket that holds nothing is worth nothing, though the pool reports a rate of 1 for it
  const holdsNothing = bucketCall.value.value1.equals(ZERO_BI) && bucketCall.value.value2.equals(ZERO_BI)
  const liveWorth = holdsNothing ? ZERO_BI : liveLp.times(rateCall.value).div(ONE_WAD_BI)
  return new LenderPosition(marked, liveLp, liveWorth, fundedWorth)
}

// Sets the lender's Lend in the bucket to what the pool holds for them, removing it if they have
// no LP left there.
//
// The position is read from chain rather than worked out from the event: a marked lender's
// removals are claims from escrow that follow different arithmetic, and TransferLP does not say
// how much LP moved in each bucket.
//
// The LP and the deposit time are stored values of the pool, which it always answers with. The
// rest comes from the reader contract, and if that cannot be read (see updateBucket), from the
// pool's own getters. So a lender whose only event is in a block before the reader was deployed
// still has a Lend. If the pool does not answer those either, the Lend is left as it is.
//
// Like every contract read, this returns the state at the end of the event's block, so a Lend
// already refreshed in this block is left as it is.
export function updateLend(pool: Pool, bucket: Bucket, lender: Address, block: ethereum.Block): void {
  const poolAddress = Address.fromBytes(pool.id)
  const poolContract = ERC20Pool.bind(poolAddress)
  const index = BigInt.fromI32(bucket.bucketIndex)
  const lendId = getLendId(bucket.id, lender)
  let lend = Lend.load(lendId)
  if (lend != null && lend.updatedAtBlockNumber.equals(block.number)) return

  const info = poolContract.lenderInfo(index, lender)
  const lp = info.getLpBalance_()
  if (lp.equals(ZERO_BI)) {
    if (lend != null) store.remove("Lend", lendId.toHexString())
    return
  }

  let position: LenderPosition | null
  const positionCall = PoolInfoUtils.bind(poolDeployment(pool).poolInfoUtils).try_lenderPosition(
    poolAddress,
    index,
    lender
  )
  if (!positionCall.reverted) {
    position = new LenderPosition(
      positionCall.value.getMarked_(),
      positionCall.value.getLiveLp_(),
      positionCall.value.getLiveWorth_(),
      positionCall.value.getFundedWorth_()
    )
  } else {
    position = lenderPositionFromPool(poolContract, index, lender, lp)
  }
  if (position == null) {
    log.warning("updateLend: could not read lender {} in bucket {} of pool {} at block {}; keeping the Lend as it is", [
      lender.toHexString(),
      bucket.bucketIndex.toString(),
      pool.id.toHexString(),
      block.number.toString()
    ])
    return
  }

  if (lend == null) {
    lend = new Lend(lendId)
    lend.pool = pool.id
    lend.poolAddress = pool.id.toHexString()
    lend.bucket = bucket.id
    lend.bucketIndex = bucket.bucketIndex
    lend.lender = lender
    lend.account = lender
    ensureAccount(lender)
  }
  lend.lpb = wadToDecimal(lp)
  lend.lpbValueInQuote = wadToDecimal(position.liveWorth.plus(position.fundedWorth))
  lend.marked = position.marked
  lend.liveLpb = wadToDecimal(position.liveLp)
  lend.fundedValueInQuote = wadToDecimal(position.fundedWorth)
  lend.depositTime = info.getDepositTime_()
  lend.updatedAtBlockNumber = block.number
  lend.updatedAtTimestamp = block.timestamp
  lend.save()
}
