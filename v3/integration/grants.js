// The grant fund side of a network: the events of its grant fund, AJNA token and burn wrapper,
// and what the chain says the subgraph's grant entities must hold once they are handled.
//
// Like integration/expected.js, the expectations are worked out from the chain alone: its logs,
// and what the contracts answer at the last block. Wherever the grant fund keeps a number itself,
// the number is taken from the fund and not added up from events, so a mapping that counts
// differently from the contract is found out.
//
// The checks are of the kinds integration/expected.js describes.
const { defaultAbiCoder: coder } = require("@ethersproject/abi")

const { interfaceOf, loadAbi, plain } = require("./chain")
const { decimal } = require("./expected")

const SOURCES = {
  fund: { abi: "grants/GrantFund" },
  token: { abi: "grants/AjnaToken", events: ["DelegateChanged", "DelegateVotesChanged"] },
  wrapper: { abi: "grants/BurnWrappedAjna", events: ["Transfer"] }
}
for (const source of Object.values(SOURCES)) {
  source.iface = interfaceOf(source.abi)
  source.byTopic = {}
  for (const entry of loadAbi(source.abi)) {
    if (entry.type !== "event") continue
    // the events the subgraph has a handler for: see NOT_INDEXED in scripts/configure.js
    if (source.events && !source.events.includes(entry.name)) continue
    source.byTopic[source.iface.getEventTopic(entry.name)] = entry
  }
}
const FUND = SOURCES.fund.iface
const TOKEN = SOURCES.token.iface

const ZERO_ADDRESS = "0x" + "00".repeat(20)
const ZERO_HASH = "0x" + "00".repeat(32)
const WAD = 10n ** 18n
// graph-node keeps this many significant digits of a BigDecimal
const SIGNIFICANT_DIGITS = 34

const utf8 = (text) => Buffer.from(text, "utf8").toString("hex")
const lower = (address) => address.toLowerCase()
const abs = (value) => (value < 0n ? -value : value)

// what a number of funding votes costs: Maths.wpow(votes, 2) in the fund
const squared = (votes) => (votes * votes + WAD / 2n) / WAD

// A WAD as the subgraph stores it: a BigDecimal, which keeps 34 significant digits and rounds
// the rest half up. Funding voting power is a number of votes squared and can be longer.
function wadDecimal(value) {
  const digits = abs(value).toString()
  if (value < 0n) {
    // a negative number is not rounded at the same digit, and none here is ever that long
    if (digits.length > SIGNIFICANT_DIGITS) throw new Error(`${value} is negative and has more digits than a BigDecimal keeps`)
    return "-" + decimal(-value)
  }
  if (digits.length <= SIGNIFICANT_DIGITS) return decimal(value)
  const dropped = digits.length - SIGNIFICANT_DIGITS
  const unit = 10n ** BigInt(dropped)
  return decimal(((value + unit / 2n) / unit) * unit)
}

// entity ids, as the mappings build them
const periodId = (distributionId) => {
  const hex = Number(distributionId).toString(16).padStart(8, "0")
  // four little-endian bytes
  return "0x" + hex.match(/../g).reverse().join("")
}
const proposalEntityId = (proposalId) => "0x" + BigInt(proposalId).toString(16).padStart(64, "0")
const periodVoteId = (period, voter) => voter + utf8("|") + periodId(period).slice(2)
const stageVoteId = (stage, proposal, voter, period) =>
  proposalEntityId(proposal) + utf8(stage) + voter.slice(2) + periodId(period).slice(2)
const paramsId = (proposal, index) => proposalEntityId(proposal) + utf8("|") + utf8(String(index))

// The contracts a config's "grants" names, with lowercase addresses. The burn wrapper is optional.
function grantContracts(grants) {
  const contracts = {}
  for (const key of ["grantFund", "ajnaToken", "burnWrappedAjna"]) {
    if (grants[key]) contracts[key] = { address: lower(grants[key].address), startBlock: grants[key].startBlock }
  }
  return contracts
}

const KINDS = ["fund", "token", "wrapper"]

// Each event the subgraph handles, in the order the chain emitted them, as
// { kind, address, name, inputs, args, block, logIndex, transactionHash }. kind is "fund",
// "token" or "wrapper", and `kinds` says which of them to look for; args maps each parameter
// name to its value.
async function grantEvents(chain, grants, headBlock, kinds = KINDS) {
  const contracts = grantContracts(grants)
  const emitters = [["fund", contracts.grantFund], ["token", contracts.ajnaToken], ["wrapper", contracts.burnWrappedAjna]].filter(
    ([kind]) => kinds.includes(kind)
  )

  const logs = []
  // in ranges a public endpoint accepts
  const step = Number(process.env.LOG_RANGE || 5000)
  for (const [kind, contract] of emitters) {
    if (!contract) continue
    const topics = [Object.keys(SOURCES[kind].byTopic)]
    for (let from = contract.startBlock; from <= headBlock; from += step) {
      const to = Math.min(from + step - 1, headBlock)
      const found = await chain.rpc("eth_getLogs", [
        { address: contract.address, topics, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) }
      ])
      for (const entry of found) logs.push({ kind, entry })
    }
  }
  logs.sort(
    (a, b) => Number(a.entry.blockNumber) - Number(b.entry.blockNumber) || Number(a.entry.logIndex) - Number(b.entry.logIndex)
  )

  return logs.map(({ kind, entry }) => {
    const source = SOURCES[kind]
    const event = source.byTopic[entry.topics[0]]
    const values = source.iface.parseLog(entry).args
    const args = {}
    event.inputs.forEach((input, i) => (args[input.name] = plain(values[i])))
    return {
      kind,
      address: lower(entry.address),
      name: event.name,
      inputs: event.inputs,
      args,
      block: Number(entry.blockNumber),
      logIndex: Number(entry.logIndex),
      transactionHash: entry.transactionHash
    }
  })
}

// What the grant entities must hold at `headBlock`, given the events up to it. `kinds` says which
// contracts' events those are: without the token's, nothing is expected of an account's
// delegation, and without the wrapper's, nothing of the wraps.
async function grantExpectations(chain, grants, events, headBlock, kinds = KINDS) {
  const contracts = grantContracts(grants)
  const fund = { address: contracts.grantFund.address, iface: FUND }
  const token = { address: contracts.ajnaToken.address, iface: TOKEN }

  const checks = []
  const field = (entity, id, name, value) =>
    checks.push({ kind: "field", entity, id, field: name, value: value === null ? null : String(value) })
  const count = (entity, total) => checks.push({ kind: "count", entity, count: total })

  // many reads of one contract at the last block, in as few round trips as the endpoint allows
  async function readAll(contract, calls) {
    const results = []
    const size = Number(process.env.BATCH_SIZE || 50)
    for (let start = 0; start < calls.length; start += size) {
      const slice = calls.slice(start, start + size)
      const answers = await chain.batch(
        slice.map(([fn, args]) => ({
          method: "eth_call",
          params: [
            { to: contract.address, data: contract.iface.encodeFunctionData(fn, args.map(String)) },
            "0x" + headBlock.toString(16)
          ]
        }))
      )
      answers.forEach((answer, i) => {
        if (!answer || answer.error) {
          throw new Error(`${slice[i][0]} on ${contract.address}: ${answer ? answer.error.message : "no answer"}`)
        }
        results.push(plain(contract.iface.decodeFunctionResult(slice[i][0], answer.result)))
      })
    }
    return results
  }
  const read = async (fn, args = []) => (await readAll(fund, [[fn, args]]))[0]

  /*****************************/
  /*** What the events named ***/
  /*****************************/

  const proposals = new Map() // proposal id -> { proposer, description, targets, values, calldatas }
  const votes = [] // { voter, proposal, support, weight, block }
  const slates = [] // { hash, period, block }
  const claims = [] // { voter, period, reward }
  const accounts = new Set()
  const eventCounts = {}
  let wraps = 0

  for (const event of events) {
    const { name, args } = event
    if (event.kind === "wrapper") {
      // the wrapper's token is minted in a wrap and nowhere else
      if (lower(args.from) !== ZERO_ADDRESS) continue
      wraps += 1
      accounts.add(lower(args.to))
      continue
    }
    eventCounts[name] = (eventCounts[name] || 0) + 1
    if (name === "DelegateChanged") {
      accounts.add(lower(args.delegator))
      if (lower(args.toDelegate) !== ZERO_ADDRESS) accounts.add(lower(args.toDelegate))
    } else if (name === "DelegateVotesChanged") {
      accounts.add(lower(args.delegate))
    } else if (name === "ProposalCreated") {
      proposals.set(args.proposalId, {
        proposer: lower(args.proposer),
        description: args.description,
        targets: args.targets.map(lower),
        values: args.values,
        calldatas: args.calldatas
      })
      accounts.add(lower(args.proposer))
    } else if (name === "VoteCast") {
      votes.push({ voter: lower(args.voter), proposal: args.proposalId, support: Number(args.support), weight: args.weight, block: event.block })
      accounts.add(lower(args.voter))
    } else if (name === "FundedSlateUpdated") {
      slates.push({ hash: args.fundedSlateHash, period: args.distributionId, block: event.block })
    } else if (name === "DelegateRewardClaimed") {
      claims.push({ voter: lower(args.delegateeAddress), period: args.distributionId, reward: args.rewardClaimed })
      accounts.add(lower(args.delegateeAddress))
    }
  }

  /*****************************/
  /*** The fund and its periods ***/
  /*****************************/

  const fundId = fund.address
  const [currentPeriod] = await read("getDistributionId")
  const [treasury] = await read("treasury")
  const totalClaimed = claims.reduce((sum, claim) => sum + claim.reward, 0n)
  count("GrantFund", events.some((event) => event.kind === "fund") ? 1 : 0)
  if (events.some((event) => event.kind === "fund")) {
    field("GrantFund", fundId, "treasury", decimal(treasury))
    field("GrantFund", fundId, "distributionPeriod", currentPeriod === 0n ? null : periodId(currentPeriod))
    field("GrantFund", fundId, "totalDelegationRewardsClaimed", decimal(totalClaimed))
  }

  const periodNumbers = []
  for (let n = 1n; n <= BigInt(currentPeriod); n++) periodNumbers.push(n)
  const periodInfo = await readAll(fund, periodNumbers.map((n) => ["getDistributionPeriodInfo", [n]]))
  const periods = new Map() // number -> what the fund says of it
  for (let i = 0; i < periodNumbers.length; i++) {
    const [, startBlock, endBlock, fundsAvailable, fundingVotePowerCast, slateHash] = periodInfo[i]
    const [screeningEnd] = await read("getScreeningStageEndBlock", [startBlock])
    const [fundingEnd] = await read("getFundingStageEndBlock", [startBlock])
    periods.set(periodNumbers[i], {
      startBlock: BigInt(startBlock),
      endBlock: BigInt(endBlock),
      fundsAvailable,
      fundingVotePowerCast,
      slateHash,
      screeningEnd,
      fundingEnd,
      voters: new Set()
    })
  }

  /*****************/
  /*** Proposals ***/
  /*****************/

  const proposalIds = [...proposals.keys()]
  const proposalInfo = await readAll(fund, proposalIds.map((id) => ["getProposalInfo", [id]]))
  let paramsCount = 0
  proposalIds.forEach((proposalId, i) => {
    const proposal = proposals.get(proposalId)
    const [, period, screeningVotes, tokensRequested, fundingVotes, executed] = proposalInfo[i]
    Object.assign(proposal, { period: BigInt(period), tokensRequested, fundingVotes, executed, for: 0n, against: 0n })

    const id = proposalEntityId(proposalId)
    field("Proposal", id, "proposalId", proposalId)
    field("Proposal", id, "proposer", proposal.proposer)
    field("Proposal", id, "description", proposal.description)
    field("Proposal", id, "distribution", periodId(period))
    field("Proposal", id, "executed", executed)
    field("Proposal", id, "screeningVotesReceived", decimal(screeningVotes))
    field("Proposal", id, "fundingVotesReceived", wadDecimal(fundingVotes))
    field("Proposal", id, "totalTokensRequested", decimal(tokensRequested))

    proposal.calldatas.forEach((calldata, index) => {
      // an ABI decoder's reading of what follows the selector
      const [recipient, amount] = coder.decode(["address", "uint256"], "0x" + calldata.slice(10))
      const params = paramsId(proposalId, index)
      field("ProposalParams", params, "proposal", id)
      field("ProposalParams", params, "index", index)
      field("ProposalParams", params, "target", proposal.targets[index])
      field("ProposalParams", params, "value", proposal.values[index])
      field("ProposalParams", params, "calldata", calldata)
      field("ProposalParams", params, "recipient", lower(recipient))
      field("ProposalParams", params, "tokensRequested", decimal(BigInt(amount.toString())))
      paramsCount += 1
    })
  })
  count("Proposal", proposals.size)
  count("ProposalParams", paramsCount)

  /*************/
  /*** Votes ***/
  /*************/

  // Votes on each proposal by each voter, in the stage the fund took them in: it accepts screening
  // votes up to the last block of the screening stage, and funding votes after it.
  const screeningVotes = new Map() // period|proposal|voter -> votes
  const lastFundingVote = new Map() // period|voter -> block
  for (const vote of votes) {
    const proposal = proposals.get(vote.proposal)
    const period = periods.get(proposal.period)
    period.voters.add(vote.voter)
    if (BigInt(vote.block) <= period.screeningEnd) {
      const key = `${proposal.period}|${vote.proposal}|${vote.voter}`
      screeningVotes.set(key, (screeningVotes.get(key) || 0n) + vote.weight)
    } else {
      if (vote.support === 1) proposal.for += vote.weight
      else proposal.against += vote.weight
      lastFundingVote.set(`${proposal.period}|${vote.voter}`, vote.block)
    }
  }
  for (const [proposalId, proposal] of proposals) {
    field("Proposal", proposalEntityId(proposalId), "fundingVotesPositive", decimal(proposal.for))
    field("Proposal", proposalEntityId(proposalId), "fundingVotesNegative", wadDecimal(-proposal.against))
  }
  for (const [key, total] of screeningVotes) {
    const [period, proposal, voter] = key.split("|")
    const id = stageVoteId("screening", proposal, voter, period)
    field("ScreeningVote", id, "totalVotesCast", decimal(total))
    field("ScreeningVote", id, "distributionPeriodVote", periodVoteId(period, voter))
    field("ScreeningVote", id, "proposal", proposalEntityId(proposal))
  }
  count("ScreeningVote", screeningVotes.size)

  let periodVoteCount = 0
  let fundingVoteCount = 0
  for (const [number, period] of periods) {
    const voters = [...period.voters]
    const answers = await readAll(
      fund,
      voters.flatMap((voter) => [
        ["getVotesScreening", [number, voter]],
        ["getScreeningVotesCast", [number, voter]],
        ["getVoterInfo", [number, voter]],
        ["getFundingVotesCast", [number, voter]],
        ["getHasClaimedRewards", [number, voter]],
        ["getDelegateReward", [number, voter]]
      ])
    )
    let screeningCast = 0n
    let powerUsed = 0n
    voters.forEach((voter, i) => {
      const [[screeningPower], [screeningVotesCast], [power, remaining], [fundingVotes], [claimed], [reward]] = answers.slice(i * 6, i * 6 + 6)
      screeningCast += screeningVotesCast
      powerUsed += power - remaining

      const id = periodVoteId(number, voter)
      field("DistributionPeriodVote", id, "voter", voter)
      field("DistributionPeriodVote", id, "distribution", periodId(number))
      field("DistributionPeriodVote", id, "screeningVotingPower", decimal(screeningPower))
      field("DistributionPeriodVote", id, "screeningVotesCast", decimal(screeningVotesCast))
      field("DistributionPeriodVote", id, "fundingVotingPower", wadDecimal(power))
      field("DistributionPeriodVote", id, "fundingRemainingVotingPower", wadDecimal(remaining))
      field("DistributionPeriodVote", id, "hasClaimedReward", claimed)
      field("DistributionPeriodVote", id, "rewardClaimed", claimed ? decimal(reward) : "0")
      field("DistributionPeriodVote", id, "updatedAtBlockNumber", lastFundingVote.get(`${number}|${voter}`) || 0)
      periodVoteCount += 1

      let cost = 0n
      for (const [proposalId, votesUsed] of fundingVotes) {
        const voteId = stageVoteId("funding", proposalId, voter, number)
        field("FundingVote", voteId, "totalVotesCastWad", votesUsed)
        field("FundingVote", voteId, "totalVotesCast", wadDecimal(votesUsed))
        field("FundingVote", voteId, "votingPowerUsed", wadDecimal(squared(abs(votesUsed))))
        field("FundingVote", voteId, "distributionPeriodVote", id)
        field("FundingVote", voteId, "proposal", proposalEntityId(proposalId))
        cost += squared(abs(votesUsed))
        fundingVoteCount += 1
      }
      // the fund's own books: what a voter has spent is the cost of their votes
      if (cost !== power - remaining) {
        throw new Error(`the funding votes of ${voter} in period ${number} cost ${cost}, and the fund says ${power - remaining} was spent`)
      }
    })

    const id = periodId(number)
    const claimedHere = claims.filter((claim) => claim.period === number).reduce((sum, claim) => sum + claim.reward, 0n)
    const distributed = [...proposals.values()]
      .filter((proposal) => proposal.period === number && proposal.executed)
      .reduce((sum, proposal) => sum + proposal.tokensRequested, 0n)
    field("DistributionPeriod", id, "grantFund", fundId)
    field("DistributionPeriod", id, "distributionId", number)
    field("DistributionPeriod", id, "startBlock", period.startBlock)
    field("DistributionPeriod", id, "screeningStageEndBlock", period.screeningEnd)
    field("DistributionPeriod", id, "fundingStageEndBlock", period.fundingEnd)
    field("DistributionPeriod", id, "endBlock", period.endBlock)
    field("DistributionPeriod", id, "fundsAvailable", decimal(period.fundsAvailable))
    field("DistributionPeriod", id, "fundingVotePowerCast", decimal(period.fundingVotePowerCast))
    field("DistributionPeriod", id, "topSlate", period.slateHash === ZERO_HASH ? null : period.slateHash)
    field("DistributionPeriod", id, "screeningVotesCast", decimal(screeningCast))
    field("DistributionPeriod", id, "fundingVotePowerUsedWad", powerUsed)
    field("DistributionPeriod", id, "fundingVotePowerUsed", wadDecimal(powerUsed))
    field("DistributionPeriod", id, "delegationRewardsClaimed", decimal(claimedHere))
    field("DistributionPeriod", id, "totalTokensDistributed", decimal(distributed))
  }
  count("DistributionPeriod", periods.size)
  count("DistributionPeriodVote", periodVoteCount)
  count("FundingVote", fundingVoteCount)

  /**************/
  /*** Slates ***/
  /**************/

  const slateProposals = await readAll(fund, slates.map((slate) => ["getFundedProposalSlate", [slate.hash]]))
  slates.forEach((slate, i) => {
    const [ids] = slateProposals[i]
    const inSlate = ids.map((id) => proposals.get(id))
    field("FundedSlate", slate.hash, "distribution", periodId(slate.period))
    field("FundedSlate", slate.hash, "proposals", `[${ids.map(proposalEntityId).join(", ")}]`)
    field("FundedSlate", slate.hash, "totalTokensRequested", decimal(inSlate.reduce((sum, proposal) => sum + proposal.tokensRequested, 0n)))
    field("FundedSlate", slate.hash, "totalFundingVotesReceived", wadDecimal(inSlate.reduce((sum, proposal) => sum + proposal.fundingVotes, 0n)))
    field("FundedSlate", slate.hash, "updateBlock", slate.block)
  })
  count("FundedSlate", new Set(slates.map((slate) => slate.hash)).size)

  /****************/
  /*** Accounts ***/
  /****************/

  // whom each account's votes go to, and the votes each holds, as the token has them now
  const accountList = [...accounts]
  const tokenAnswers = kinds.includes("token")
    ? await readAll(token, accountList.flatMap((account) => [["delegates", [account]], ["getVotes", [account]]]))
    : []
  accountList.forEach((account, i) => {
    const claimed = claims.filter((claim) => claim.voter === account).reduce((sum, claim) => sum + claim.reward, 0n)
    field("Account", account, "rewardsClaimed", decimal(claimed))
    if (!kinds.includes("token")) return
    const [delegate] = tokenAnswers[i * 2]
    const [held] = tokenAnswers[i * 2 + 1]
    field("Account", account, "delegatedTo", lower(delegate) === ZERO_ADDRESS ? null : lower(delegate))
    field("Account", account, "tokensDelegated", decimal(held))
  })

  /**************/
  /*** Events ***/
  /**************/

  const names = ["DistributionPeriodStarted", "FundTreasury", "ProposalCreated", "VoteCast", "FundedSlateUpdated", "ProposalExecuted", "DelegateRewardClaimed"]
  if (kinds.includes("token")) names.push("DelegateChanged", "DelegateVotesChanged")
  for (const name of names) count(name, eventCounts[name] || 0)
  if (contracts.burnWrappedAjna && kinds.includes("wrapper")) count("BurnWrap", wraps)

  return checks
}

// the ids the mappings give the grant entities
const ids = { periodId, proposalEntityId, periodVoteId, stageVoteId, paramsId }

module.exports = { grantContracts, grantEvents, grantExpectations, ids, wadDecimal }
