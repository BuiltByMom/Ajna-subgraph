#!/usr/bin/env node
// Attacks the indexer through the local chain, after integration/scenario.js has built it.
//
//   node integration/hostile.js
//
// Anyone can deploy a pool for any token, and call a pool with any arguments. A mapping that
// aborts on what such a token answers, or on such an argument, stops the subgraph for every
// pool, so each case here is something a stranger could do for the price of a transaction:
//
//   - a token that answers `decimals()` with a number no integer type holds, once its pool exists
//   - a token whose name, symbol and decimals cannot be read at all
//   - a megabyte of name, and a symbol cut in the middle of a character if cut carelessly
//   - a name and a symbol that are not text
//   - a quote token whose `balanceOf` reverts, which makes the pool's readers revert
//   - LP allowances for bucket indexes that are no bucket
//   - hundreds of LP transferors approved in one call, which a pool puts no limit on
//
// Then the grant fund. The real one is a fixed contract that checks what it is given, so what a
// stranger controls there is narrow: a proposal's description, which is any bytes of any length,
// the 12 bytes above each recipient in its calldata, and how many transfers it lists. The chain
// has no grant fund, so integration/hostile/src/HostileGrantFund.sol stands in for the fund, the
// AJNA token and the burn wrapper. It goes further than a stranger could: it emits events the
// real contracts never would, and answers no read it was not told to, as a fund does whose node
// cannot serve the block.
//
//   - a period started on a fund that cannot be read at all
//   - a description of half a megabyte, and one that is not text
//   - a proposal of three hundred transfers, with a recipient the fund would accept and an ABI
//     decoder would not, and one whose calls are not transfers
//   - votes on a proposal nobody made, a reason that is not text, a slate that cannot be read,
//     a claim for a period that never was, and a proposal executed twice
//   - a second period on a fund that does answer, with stages three blocks long
//   - three hundred accounts delegating to one, and a delegation to nobody
//
// It needs integration/hostile/ built by scripts/local-chain.sh, which runs this. It writes
// integration/.out/hostile.json: the block it ended at, and what the subgraph must hold then,
// which integration/reconcile.js checks. It adds the three stand-ins to integration/.out/local.json
// as the chain's grant contracts, so that the subgraph built for the chain indexes them.
//
// Not attacked: a call that burns all its gas. A node answers it with an out-of-gas error, which
// graph-node takes for a revert from geth, reth and nethermind but not from anvil, whose wording
// it does not know. On this chain it would wait for ever.
const fs = require("fs")
const path = require("path")

const { defaultAbiCoder: coder } = require("@ethersproject/abi")

const { Chain, artifact, interfaceOf, wad } = require("./chain")
const { ids } = require("./grants")

const OUT = path.join(__dirname, ".out")

const POOL = interfaceOf("ERC20Pool")
const FACTORY = interfaceOf("ERC20PoolFactory")
const GRANT_FUND = interfaceOf("grants/GrantFund")

// the calls a token is asked for its metadata with, and for a balance
const NAME = "0x06fdde03"
const SYMBOL = "0x95d89b41"
const DECIMALS = "0x313ce567"
const BALANCE_OF = "0x70a08231"
// how a HostileToken answers: see integration/hostile/src/HostileToken.sol
const RETURN = 0
const REVERT = 1
const NOTHING = 2
const LONG = 3

const MAX = (1n << 256n) - 1n
const FIVE_PERCENT = wad("0.05")
// the longest name or symbol the subgraph keeps (MAX_TOKEN_TEXT_LENGTH)
const TEXT_LIMIT = 128

const utf8 = (text) => Buffer.from(text, "utf8").toString("hex")
const word = (value) => coder.encode(["uint256"], [value.toString()])

// abi.encode(string) of bytes that need not be text
function rawString(hex) {
  const length = hex.length / 2
  return "0x" + (32).toString(16).padStart(64, "0") + length.toString(16).padStart(64, "0") + hex.padEnd(Math.ceil(length / 32) * 64, "0")
}

// What graph-node makes of bytes that are meant as text: each run of bytes that is not UTF-8
// becomes a replacement character, and null characters, which Postgres does not store, go.
function asStored(hex) {
  return Buffer.from(hex, "hex").toString("utf8").replace(/\u0000/g, "")
}

async function main() {
  const scenario = JSON.parse(fs.readFileSync(path.join(OUT, "scenario.json"), "utf8"))
  const chain = new Chain(process.env.RPC_URL || scenario.rpcUrl)
  await chain.useFixedClock()

  const Hostile = artifact(path.join(OUT, "hostile"), "HostileToken.sol", "HostileToken")
  const { deployer, lenderA, other } = scenario.accounts
  const factory = { address: scenario.deployments[0].factory.address, iface: FACTORY }
  const honestQuote = scenario.tokens.quote
  const honestCollateral = scenario.tokens.coll

  const checks = []
  // a null value says the field must hold nothing
  const field = (entity, id, name, value) =>
    checks.push({ kind: "field", entity, id, field: name, value: value === null ? null : String(value) })
  const absent = (entity, id) => checks.push({ kind: "absent", entity, id })
  const token = (decimals) => chain.deploy(deployer, Hostile, [decimals])
  const answer = (hostile, selector, data, mode) => chain.send(deployer, hostile, "setAnswer", [selector, data, mode])

  // Deploys a pool and runs `after` in the same block. An indexer reads the chain as it is at the
  // end of the block, so it sees what `after` left, while the factory saw what came before.
  async function deployPool(collateral, quote, after = async () => {}) {
    let deployed
    const block = await chain.inOneBlock(async () => {
      deployed = await chain.send(deployer, factory, "deployPool", [collateral, quote, FIVE_PERCENT])
      await after()
    })
    const pool = String(deployed.returned[0]).toLowerCase()
    field("Pool", pool, "createdAtBlockNumber", block)
    return { address: pool, iface: POOL, block }
  }
  const expectToken = (hostile, name, symbol, decimals) => {
    field("Token", hostile.address, "name", name)
    field("Token", hostile.address, "symbol", symbol)
    field("Token", hostile.address, "decimals", decimals)
  }

  // 1. The factory is told 6 decimals. From the end of that block on, the token says 2^255.
  let hostile = await token(6)
  await deployPool(hostile.address, honestQuote, () => answer(hostile, DECIMALS, word(1n << 255n), RETURN))
  expectToken(hostile, "Hostile", "HOSTILE", 6)

  // 2. The name reverts, the symbol answers nothing, and the decimals, 8 for the factory, revert after.
  hostile = await token(8)
  await answer(hostile, NAME, "0x", REVERT)
  await answer(hostile, SYMBOL, "0x", NOTHING)
  await deployPool(hostile.address, honestQuote, () => answer(hostile, DECIMALS, "0x", REVERT))
  expectToken(hostile, "unknown", "unknown", 8)

  // 3. A megabyte of name. A symbol whose character at the limit takes two UTF-16 code units: cut
  // between them, it is not text, and saving it fails.
  hostile = await token(18)
  await answer(hostile, NAME, word(1_000_000), LONG)
  await answer(hostile, SYMBOL, coder.encode(["string"], ["A".repeat(TEXT_LIMIT - 1) + "\u{1F680}" + "B"]), RETURN)
  await deployPool(hostile.address, honestQuote)
  expectToken(hostile, "A".repeat(TEXT_LIMIT), "A".repeat(TEXT_LIMIT - 1), 18)

  // 4. A name with null bytes, bytes that are not UTF-8 and an encoded surrogate. A symbol that
  // only decodes as a bytes32, and is not text either.
  const notText = "41004200fffeeda080225c43"
  const notTextBytes32 = "ff00fe00" + "41".repeat(28)
  hostile = await token(18)
  await answer(hostile, NAME, rawString(notText), RETURN)
  await answer(hostile, SYMBOL, "0x" + notTextBytes32, RETURN)
  await deployPool(hostile.address, honestQuote)
  expectToken(hostile, asStored(notText), asStored(notTextBytes32), 18)

  // 5. A quote token whose balanceOf reverts from the block of the first deposit on. The pool's
  // readers ask it for the pool's balance, so they revert: the pool stays as it was last read,
  // its actions are still counted, and every other pool is untouched.
  hostile = await token(18)
  const pool = await deployPool(honestCollateral, hostile.address)
  await chain.send(deployer, hostile, "mint", [lenderA, wad(1000)])
  await chain.send(lenderA, hostile, "approve", [pool.address, MAX])
  await chain.inOneBlock(async () => {
    await chain.send(lenderA, pool, "addQuoteToken", [wad(100), 4100, MAX])
    await answer(hostile, BALANCE_OF, "0x", REVERT)
  })
  await chain.send(lenderA, pool, "approveLPTransferors", [[other]])
  expectToken(hostile, "Hostile", "HOSTILE", 18)
  field("Pool", pool.address, "updatedAtBlockNumber", pool.block)
  field("Pool", pool.address, "txCount", 2)

  // 6. LP allowances at indexes past the last bucket, which the pool accepts and the subgraph
  // skips, beside one at a real bucket. The spender is an address nothing else has used.
  const p1 = { address: scenario.pools.P1, iface: POOL }
  const spender = hostile.address
  const far = (1n << 255n).toString()
  await chain.send(lenderA, p1, "increaseLPAllowance", [spender, [far, "4100", MAX.toString()], ["1", "1", "1"]])
  await chain.send(lenderA, p1, "decreaseLPAllowance", [spender, [far], ["1"]])
  await chain.send(lenderA, p1, "revokeLPAllowance", [spender, [far, MAX.toString()]])
  const listId = p1.address + utf8("|") + lenderA.slice(2) + utf8("|") + spender.slice(2)
  field("LPAllowance", listId + utf8("|4100"), "amount", "0.000000000000000001")
  absent("LPAllowance", listId + utf8(`|${far}`))
  absent("LPAllowance", listId + utf8(`|${MAX}`))

  // 7. Four hundred transferors approved in one call, approved again, and every other one
  // revoked. The subgraph keeps each as its own entity: kept as one list, every call would store
  // the whole list again, and a lender could make that as long as they liked.
  const crowd = Array.from({ length: 400 }, (_, i) => "0x" + (0xc0ffee0000n + BigInt(i)).toString(16).padStart(40, "0"))
  await chain.send(lenderA, p1, "approveLPTransferors", [crowd])
  await chain.send(lenderA, p1, "approveLPTransferors", [crowd])
  await chain.send(lenderA, p1, "revokeLPTransferors", [crowd.filter((_, i) => i % 2 === 1)])
  const transferorId = (transferor) => p1.address + utf8("|") + lenderA.slice(2) + utf8("|") + transferor.slice(2)
  for (const i of [0, 398]) field("LPTransferor", transferorId(crowd[i]), "transferor", crowd[i])
  for (const i of [1, 399]) absent("LPTransferor", transferorId(crowd[i]))

  const grants = await attackGrants(chain, scenario, field, absent, (entity, total) => checks.push({ kind: "count", entity, count: total }))
  // the subgraph built for this chain indexes the stand-ins as its grant fund, token and wrapper
  const localFile = path.join(OUT, "local.json")
  const local = JSON.parse(fs.readFileSync(localFile, "utf8"))
  local.grants = grants
  fs.writeFileSync(localFile, JSON.stringify(local, null, 2) + "\n")

  await chain.mine()
  const headBlock = await chain.blockNumber()
  fs.writeFileSync(path.join(OUT, "hostile.json"), JSON.stringify({ headBlock, checks }, null, 2) + "\n")
  console.log(`hostile tokens and arguments are on the chain, which now ends at block ${headBlock}`)
}

// The grant fund's side of the attack. Returns the three stand-ins as a config's "grants".
async function attackGrants(chain, scenario, field, absent, count) {
  const Standin = artifact(path.join(OUT, "hostile"), "HostileGrantFund.sol", "HostileGrantFund")
  const { deployer, lenderA, lenderB, other } = scenario.accounts
  const fund = await chain.deploy(deployer, Standin)
  const token = await chain.deploy(deployer, Standin)
  const wrapper = await chain.deploy(deployer, Standin)
  const ajna = scenario.tokens.ajna

  const nextBlock = async () => (await chain.blockNumber()) + 1
  const blockOf = (sent) => Number(sent.receipt.blockNumber)
  // numbers as the ABI library takes them
  const encodable = (value) => (Array.isArray(value) ? value.map(encodable) : typeof value === "string" ? value : String(value))
  // what the stand-in answers from now on to a read of the grant fund
  const answer = (fn, args, types, values) =>
    chain.send(deployer, fund, "setAnswer", [GRANT_FUND.encodeFunctionData(fn, encodable(args)), coder.encode(types, encodable(values))])
  const transfer = (recipient, amount, padding = "0".repeat(24)) =>
    "0xa9059cbb" + padding + recipient.slice(2) + BigInt(amount).toString(16).padStart(64, "0")
  const propose = (from, id, calldatas, description) =>
    chain.send(from, fund, "propose", [id, calldatas.map(() => ajna), calldatas.map(() => 0), calldatas, 0, "0x" + description])
  const vote = (from, id, support, votes, reason = "") => chain.send(from, fund, "vote", [id, support, wad(votes), "0x" + reason])

  const period = ids.periodId
  const proposal = ids.proposalEntityId
  const fundId = fund.address
  // mainnet's stage lengths, which a period gets when its fund cannot say where its stages end
  const SCREENING = 525_600
  const FUNDING = 72_000

  // 8. A period on a fund that answers nothing. Its stages get mainnet's lengths, and what only
  // the fund could say stays unknown.
  await chain.send(deployer, fund, "fundTreasury", [wad(1000), wad(1000)])
  const start1 = blockOf(await chain.send(deployer, fund, "startPeriod", [1, 0]))
  field("DistributionPeriod", period(1), "startBlock", start1)
  field("DistributionPeriod", period(1), "screeningStageEndBlock", start1 + SCREENING)
  field("DistributionPeriod", period(1), "fundingStageEndBlock", start1 + SCREENING + FUNDING)
  field("DistributionPeriod", period(1), "fundsAvailable", null)
  field("DistributionPeriod", period(1), "updatedAtBlockNumber", 0)

  // 9. A description of half a megabyte, built by the stand-in, and one that is not text: null
  // bytes, bytes that are not UTF-8 and an encoded surrogate.
  const LONG = 11n
  const NOT_TEXT = 12n
  const notText = "41004200fffeeda080225c43"
  await chain.send(other, fund, "proposeLong", [LONG, ajna, transfer(lenderB, wad(5)), 0, 500_000])
  await propose(other, NOT_TEXT, [transfer(lenderB, wad(6))], notText)
  field("Proposal", proposal(LONG), "description", "A".repeat(500_000))
  field("Proposal", proposal(LONG), "proposer", other)
  field("Proposal", proposal(LONG), "distribution", period(1))
  field("Proposal", proposal(LONG), "totalTokensRequested", "5")
  field("Proposal", proposal(NOT_TEXT), "description", asStored(notText))
  field("ProposalParams", ids.paramsId(NOT_TEXT, 0), "recipient", lenderB)

  // 10. Three hundred transfers in one proposal. The first names its recipient with the 12 bytes
  // above the address set, which the fund accepts and an ABI decoder refuses. Then a proposal
  // whose calls are not transfers at all, which the fund would refuse.
  const MANY = (1n << 255n) + 13n // an id with its top bit set, as half of all ids have
  const ODD = 14n
  const recipient = (i) => "0x" + (0xbeef0000n + BigInt(i)).toString(16).padStart(40, "0")
  const many = Array.from({ length: 300 }, (_, i) => transfer(recipient(i), wad(1), i === 0 ? "f".repeat(24) : undefined))
  await propose(other, MANY, many, utf8("many"))
  await propose(other, ODD, ["0xa9059cbb", transfer(lenderB, wad(7)), "0x"], utf8("odd"))
  field("Proposal", proposal(MANY), "proposalId", MANY)
  field("Proposal", proposal(MANY), "totalTokensRequested", "300")
  field("ProposalParams", ids.paramsId(MANY, 0), "recipient", recipient(0))
  field("ProposalParams", ids.paramsId(MANY, 0), "tokensRequested", "1")
  field("ProposalParams", ids.paramsId(MANY, 299), "recipient", recipient(299))
  field("ProposalParams", ids.paramsId(MANY, 299), "index", 299)
  absent("ProposalParams", ids.paramsId(MANY, 300))
  field("Proposal", proposal(ODD), "totalTokensRequested", "7")
  field("ProposalParams", ids.paramsId(ODD, 0), "tokensRequested", "0")
  field("ProposalParams", ids.paramsId(ODD, 0), "recipient", "0x" + "00".repeat(20))
  field("ProposalParams", ids.paramsId(ODD, 2), "calldata", "0x")

  // 11. Screening votes on a fund that cannot say what power the voter has, one with a reason
  // that is not text. Then what the real fund never emits: a vote on a proposal nobody made, a
  // slate that cannot be read, a claim for a period that never was, and an execution twice over.
  const NOBODYS = 99n
  await vote(lenderA, MANY, 1, 10)
  await vote(lenderA, MANY, 1, 5, notText)
  await vote(lenderA, NOBODYS, 1, 3)
  const slate = "0x" + "5a".repeat(32)
  await chain.send(deployer, fund, "updateSlate", [1, slate])
  await chain.send(lenderA, fund, "claim", [9, wad(2)])
  await chain.send(deployer, fund, "execute", [ODD])
  await chain.send(deployer, fund, "execute", [ODD])
  await chain.send(deployer, fund, "execute", [NOBODYS])
  const votes1 = ids.periodVoteId(1, lenderA)
  field("ScreeningVote", ids.stageVoteId("screening", MANY, lenderA, 1), "totalVotesCast", "15")
  absent("ScreeningVote", ids.stageVoteId("screening", NOBODYS, lenderA, 1))
  field("DistributionPeriodVote", votes1, "screeningVotingPower", null)
  field("DistributionPeriodVote", votes1, "screeningVotesCast", "15")
  field("Proposal", proposal(MANY), "screeningVotesReceived", "15")
  field("DistributionPeriod", period(1), "screeningVotesCast", "15")
  field("FundedSlate", slate, "proposals", "[]")
  field("DistributionPeriod", period(1), "topSlate", slate)
  absent("DistributionPeriod", period(9))
  field("Proposal", proposal(ODD), "executed", true)
  field("DistributionPeriod", period(1), "totalTokensDistributed", "7")
  absent("Proposal", proposal(NOBODYS))

  // 12. A second period, on a fund that answers: its stages are three blocks long, it has set
  // aside 30 of a treasury of 1,000, and it knows the voter's power. Each block's answers are
  // set in that block, which is where an indexer reads them.
  const start2 = await nextBlock()
  await chain.inOneBlock(async () => {
    await chain.send(deployer, fund, "startPeriod", [2, start2 + 9])
    await answer("getScreeningStageEndBlock", [start2], ["uint256"], [start2 + 3])
    await answer("getFundingStageEndBlock", [start2], ["uint256"], [start2 + 6])
    await answer("treasury", [], ["uint256"], [wad(970)])
    await answer("getDistributionPeriodInfo", [2], ["uint24", "uint48", "uint48", "uint128", "uint256", "bytes32"], [2, start2, start2 + 9, wad(30), 0, "0x" + "00".repeat(32)])
    await answer("getVotesScreening", [2, lenderA], ["uint256"], [wad(100)])
  })
  const FOR = 21n
  const AGAINST = 22n
  await chain.inOneBlock(async () => {
    await propose(other, FOR, [transfer(lenderB, wad(20))], utf8("for"))
    await propose(other, AGAINST, [transfer(lenderB, wad(4))], utf8("against"))
  })
  await vote(lenderA, FOR, 1, 40)
  // the last block of the screening stage still takes a screening vote
  if ((await nextBlock()) !== start2 + 3) throw new Error("the second period's blocks are not where the attack expects them")
  await vote(lenderA, AGAINST, 1, 8)
  // three votes for and four against cost 9 and 16 of the voter's 10,000
  const voterInfo = (remaining) => answer("getVoterInfo", [2, lenderA], ["uint128", "uint128", "uint256"], [wad(10000), wad(remaining), 2])
  const periodInfo = (cast) =>
    answer("getDistributionPeriodInfo", [2], ["uint24", "uint48", "uint48", "uint128", "uint256", "bytes32"], [2, start2, start2 + 9, wad(30), wad(cast), "0x" + "00".repeat(32)])
  await chain.inOneBlock(async () => {
    await vote(lenderA, FOR, 1, 3)
    await vote(lenderA, AGAINST, 0, 4)
    await voterInfo(9975)
    await periodInfo(5)
  })
  // two more for the same proposal make five, which cost 25: 16 more
  const lastVote = await nextBlock()
  await chain.inOneBlock(async () => {
    await vote(lenderA, FOR, 1, 2)
    await voterInfo(9959)
    await periodInfo(6.4)
  })
  // a slate that names a proposal nobody made beside one that was
  const slate2 = "0x" + "6b".repeat(32)
  await chain.inOneBlock(async () => {
    await chain.send(deployer, fund, "updateSlate", [2, slate2])
    await answer("getFundedProposalSlate", [slate2], ["uint256[]"], [[NOBODYS, FOR]])
  })
  await chain.send(deployer, fund, "execute", [FOR])
  // a reward for the first period, claimed while the second is the latest, and one of nothing
  await chain.send(lenderA, fund, "claim", [1, wad(1.5)])
  await chain.send(lenderA, fund, "claim", [2, 0])

  const votes2 = ids.periodVoteId(2, lenderA)
  const forVotes = ids.stageVoteId("funding", FOR, lenderA, 2)
  const againstVotes = ids.stageVoteId("funding", AGAINST, lenderA, 2)
  field("GrantFund", fundId, "treasury", "970")
  field("GrantFund", fundId, "distributionPeriod", period(2))
  field("GrantFund", fundId, "totalDelegationRewardsClaimed", "3.5")
  field("DistributionPeriod", period(2), "screeningStageEndBlock", start2 + 3)
  field("DistributionPeriod", period(2), "fundingStageEndBlock", start2 + 6)
  field("DistributionPeriod", period(2), "fundsAvailable", "30")
  field("DistributionPeriod", period(2), "fundingVotePowerCast", "6.4")
  field("DistributionPeriod", period(2), "updatedAtBlockNumber", lastVote)
  field("DistributionPeriod", period(2), "screeningVotesCast", "48")
  field("DistributionPeriod", period(2), "fundingVotePowerUsed", "41")
  field("DistributionPeriod", period(2), "fundingVotePowerUsedWad", wad(41))
  field("DistributionPeriod", period(2), "topSlate", slate2)
  field("DistributionPeriod", period(2), "totalTokensDistributed", "20")
  field("DistributionPeriod", period(2), "delegationRewardsClaimed", "0")
  field("DistributionPeriod", period(1), "delegationRewardsClaimed", "1.5")
  field("Proposal", proposal(FOR), "distribution", period(2))
  field("Proposal", proposal(FOR), "screeningVotesReceived", "40")
  field("Proposal", proposal(FOR), "fundingVotesReceived", "5")
  field("Proposal", proposal(FOR), "fundingVotesPositive", "5")
  field("Proposal", proposal(FOR), "executed", true)
  field("Proposal", proposal(AGAINST), "screeningVotesReceived", "8")
  field("Proposal", proposal(AGAINST), "fundingVotesReceived", "-4")
  field("Proposal", proposal(AGAINST), "fundingVotesNegative", "-4")
  field("ScreeningVote", ids.stageVoteId("screening", AGAINST, lenderA, 2), "totalVotesCast", "8")
  field("FundingVote", forVotes, "totalVotesCast", "5")
  field("FundingVote", forVotes, "votingPowerUsed", "25")
  field("FundingVote", againstVotes, "totalVotesCastWad", -wad(4))
  field("FundingVote", againstVotes, "votingPowerUsed", "16")
  field("DistributionPeriodVote", votes2, "screeningVotingPower", "100")
  field("DistributionPeriodVote", votes2, "screeningVotesCast", "48")
  field("DistributionPeriodVote", votes2, "fundingVotingPower", "10000")
  field("DistributionPeriodVote", votes2, "fundingRemainingVotingPower", "9959")
  field("DistributionPeriodVote", votes2, "updatedAtBlockNumber", lastVote)
  field("DistributionPeriodVote", votes2, "hasClaimedReward", true)
  field("DistributionPeriodVote", votes2, "rewardClaimed", "0")
  field("DistributionPeriodVote", votes1, "hasClaimedReward", true)
  field("DistributionPeriodVote", votes1, "rewardClaimed", "1.5")
  field("FundedSlate", slate2, "proposals", `[${proposal(FOR)}]`)
  field("FundedSlate", slate2, "totalTokensRequested", "20")
  field("FundedSlate", slate2, "totalFundingVotesReceived", "5")
  field("Account", lenderA, "rewardsClaimed", "3.5")
  count("DistributionPeriod", 2)
  count("Proposal", 6)
  count("ProposalParams", 307)
  count("FundedSlate", 2)
  count("VoteCast", 8)
  count("DelegateRewardClaimed", 3)
  count("ProposalExecuted", 4)

  // 13. Three hundred accounts delegate to one, which costs that one nothing: no list of them is
  // kept. One delegates onward to nobody, and the votes are what the token last said.
  const delegate = "0x" + "d1".repeat(20)
  const firstDelegator = 0xde1e0000n
  const delegator = (i) => "0x" + (firstDelegator + BigInt(i)).toString(16).padStart(40, "0")
  await chain.send(deployer, token, "delegateMany", [firstDelegator, 300, delegate])
  await chain.send(deployer, token, "delegate", [delegator(7), delegate, "0x" + "00".repeat(20)])
  await chain.send(deployer, token, "delegate", [delegator(8), delegate, delegator(8)])
  await chain.send(deployer, token, "votesChanged", [delegate, 0, wad(12345)])
  await chain.send(deployer, token, "votesChanged", [delegate, wad(99), wad(12000.5)])
  field("Account", delegator(0), "delegatedTo", delegate)
  field("Account", delegator(299), "delegatedTo", delegate)
  field("Account", delegator(7), "delegatedTo", null)
  field("Account", delegator(8), "delegatedTo", delegator(8))
  field("Account", delegate, "tokensDelegated", "12000.5")
  field("Account", delegate, "delegatedTo", null)
  absent("Account", "0x" + "00".repeat(20))
  count("DelegateChanged", 302)
  count("DelegateVotesChanged", 2)

  // 14. The wrapped token minted, moved and burned: only the mint is a wrap.
  await chain.send(deployer, wrapper, "transfer", ["0x" + "00".repeat(20), lenderB, wad(250)])
  await chain.send(deployer, wrapper, "transfer", [lenderB, other, wad(50)])
  await chain.send(deployer, wrapper, "transfer", [other, "0x" + "00".repeat(20), wad(50)])
  count("BurnWrap", 1)

  return {
    description: "integration/hostile/src/HostileGrantFund.sol, standing in for each of the three",
    grantFund: { address: fund.address, startBlock: fund.block },
    ajnaToken: { address: token.address, startBlock: token.block },
    burnWrappedAjna: { address: wrapper.address, startBlock: wrapper.block }
  }
}

main().catch((error) => {
  console.error(`hostile: ${error.message}`)
  process.exit(1)
})
