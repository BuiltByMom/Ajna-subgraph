#!/usr/bin/env node
// Records the history of a network's grant fund into a Matchstick test, so that every event the
// fund has emitted runs through the mappings wherever the tests run, with no chain needed.
//
//   RPC_URL=<endpoint> node integration/record-grants.js <config file> <last block>
//
// The config is one that names a grant fund under "grants", such as config/mainnet.json. The
// endpoint must serve state back to the fund's start block. LOG_RANGE sets how many blocks are
// asked for logs at a time (default 5000).
//
// It writes tests/recorded/<network>-grants.test.ts:
//
//   - every event of the fund up to the last block, in order, with its real block, timestamp,
//     transaction hash and log index
//   - every contract read a handler makes, mocked with what the fund returned at the end of the
//     event's block: the state a handler's read sees on a graph-node
//   - what the chain says the entities must hold at the last block: integration/grants.js
//
// The AJNA token's delegation and the burn wrapper are left out. Their events outnumber the
// fund's and their handlers copy an event's values into an entity: integration/reconcile.js
// checks them on a graph-node, against the token itself.
//
// History does not change, so a recording made again at the same last block is the same file.
// The test needs a config that has a grant fund to compile, as tests/fixtures/two-factories.json
// has. The addresses in it are the network's own: nothing in the mappings depends on them.
//
// The test is written in the calls of tests/utils/grant-replay.ts, one for each event and one for
// each entity. Accounts and proposal ids are kept in tables at the top and named by their place
// in them, which keeps the file a size the AssemblyScript compiler takes.
const fs = require("fs")
const path = require("path")

const { ROOT, Chain, interfaceOf, loadAbi, plain } = require("./chain")
const { grantContracts, grantEvents, grantExpectations } = require("./grants")

// the fund alone: see above
const KINDS = ["fund"]
// how many lines one generated function holds: a function of thousands of lines is slow to compile
const LINES_PER_FUNCTION = 150

const FUND = interfaceOf("grants/GrantFund")
const FUND_ABI = loadAbi("grants/GrantFund")

// every read the grant fund mapping makes
const READS = {}
for (const fn of [
  "treasury",
  "getScreeningStageEndBlock",
  "getFundingStageEndBlock",
  "getDistributionPeriodInfo",
  "getVotesScreening",
  "getVoterInfo",
  "getFundedProposalSlate"
]) {
  const entry = FUND_ABI.find((candidate) => candidate.type === "function" && candidate.name === fn)
  if (!entry) throw new Error(`the grant fund has no function ${fn}`)
  READS[fn] = {
    fn,
    entry,
    signature: `${fn}(${entry.inputs.map((input) => input.type).join(",")}):(${entry.outputs.map((output) => output.type).join(",")})`,
    constant: `SIG_${fn.replace(/[A-Z]/g, (letter) => "_" + letter).toUpperCase()}`
  }
}

async function main() {
  const [configArg, headArg] = process.argv.slice(2)
  if (!configArg || !/^\d+$/.test(headArg || "")) throw new Error("usage: record-grants.js <config file> <last block>")
  if (!process.env.RPC_URL) throw new Error("set RPC_URL to an endpoint of the network")

  const configPath = path.resolve(configArg)
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"))
  if (!config.grants) throw new Error(`${configArg} names no grant fund`)
  const headBlock = Number(headArg)
  const chain = new Chain(process.env.RPC_URL)
  const fund = grantContracts(config.grants).grantFund.address
  const target = path.join(ROOT, "tests", "recorded", `${config.network}-grants.test.ts`)

  const events = await grantEvents(chain, config.grants, headBlock, KINDS)

  /**************/
  /*** Tables ***/
  /**************/

  // The accounts and proposals the events name. In the test each is written once, in a table,
  // and everywhere else by its place there: H[3] is an account's 40 hex digits, X[5] a proposal
  // id's 64, and D[5] the same id in decimal.
  const accounts = []
  const proposalIds = []
  const account = (address) => {
    const bare = address.toLowerCase().slice(2)
    if (!accounts.includes(bare)) accounts.push(bare)
  }
  for (const { name, args } of events) {
    if (name === "ProposalCreated") {
      account(args.proposer)
      proposalIds.push(args.proposalId)
    } else if (name === "VoteCast") {
      account(args.voter)
    } else if (name === "DelegateRewardClaimed") {
      account(args.delegateeAddress)
    }
  }
  const tokens = new Map()
  accounts.forEach((bare, i) => tokens.set(bare, `H[${i}]`))
  proposalIds.forEach((id, i) => {
    tokens.set(id.toString(16).padStart(64, "0"), `X[${i}]`)
    tokens.set(id.toString(), `D[${i}]`)
  })
  // the longest first: a decimal id must not be taken for the digits of a longer one
  const pattern = new RegExp([...tokens.keys()].sort((a, b) => b.length - a.length).join("|"), "g")

  // a string as the AssemblyScript that builds it, with what is in the tables taken from them
  function text(value) {
    const string = String(value)
    const parts = []
    let last = 0
    for (const match of string.matchAll(pattern)) {
      if (match.index > last) parts.push(JSON.stringify(string.slice(last, match.index)))
      parts.push(tokens.get(match[0]))
      last = match.index + match[0].length
    }
    if (last < string.length || parts.length === 0) parts.push(JSON.stringify(string.slice(last)))
    return parts.join(" + ")
  }
  const list = (values) => `[${values.map(text).join(", ")}]`

  // a value of a contract read as the AssemblyScript that builds it
  function expression(type, value) {
    if (type === "address") return `A(${text(value.toLowerCase())})`
    if (/^u?int\d*$/.test(type)) return `U(${text(value)})`
    if (/^bytes\d+$/.test(type)) return `F(${text(value)})`
    if (/^u?int\d*\[\]$/.test(type)) return `UA(${list(value)})`
    throw new Error(`no expression for a value of type ${type}`)
  }

  /*************************/
  /*** Mocks and events  ***/
  /*************************/

  // What the fund's handlers know as the events arrive, to tell which reads each block's
  // handlers make: the latest period, each proposal's period, and where screening ends in each.
  let currentPeriod = null
  const periodOf = new Map() // proposal id -> period
  const screeningEnd = new Map() // period -> block

  const byBlock = new Map()
  for (const event of events) {
    if (!byBlock.has(event.block)) byBlock.set(event.block, [])
    byBlock.get(event.block).push(event)
  }

  const replay = []
  const lastMocked = new Map() // mock -> the value it last returned
  let mockCount = 0

  for (const [block, blockEvents] of byBlock) {
    // the reads this block's handlers make, each once
    const probes = new Map()
    const probe = (fn, args) => probes.set(`${fn}(${args.join(",")})`, { read: READS[fn], args })
    for (const { name, args } of blockEvents) {
      if (name === "DistributionPeriodStarted") {
        currentPeriod = args.distributionId
        probe("treasury", [])
        probe("getScreeningStageEndBlock", [args.startBlock])
        probe("getFundingStageEndBlock", [args.startBlock])
        probe("getDistributionPeriodInfo", [currentPeriod])
        const [end] = await chain.call({ address: fund, iface: FUND }, "getScreeningStageEndBlock", [args.startBlock], block)
        screeningEnd.set(currentPeriod, end)
      } else if (name === "ProposalCreated") {
        periodOf.set(args.proposalId, currentPeriod)
      } else if (name === "VoteCast") {
        const period = periodOf.get(args.proposalId)
        probe("getVotesScreening", [period, args.voter])
        if (BigInt(block) > screeningEnd.get(period)) {
          probe("getVoterInfo", [period, args.voter])
          probe("getDistributionPeriodInfo", [period])
        }
      } else if (name === "FundedSlateUpdated") {
        probe("getFundedProposalSlate", [args.fundedSlateHash])
      }
    }

    const wanted = [...probes.values()]
    const answers = await chain.batch(
      wanted.map(({ read, args }) => ({
        method: "eth_call",
        params: [{ to: fund, data: FUND.encodeFunctionData(read.fn, args.map(String)) }, "0x" + block.toString(16)]
      }))
    )
    wanted.forEach(({ read, args }, i) => {
      const answer = answers[i]
      if (!answer || answer.error) throw new Error(`${read.fn} at block ${block}: ${answer ? answer.error.message : "no answer"}`)
      const argsCode = "[" + read.entry.inputs.map((input, k) => expression(input.type, args[k])).join(", ") + "]"
      const call = `FUND, "${read.fn}", ${read.constant}, ${argsCode}`
      const values = plain(FUND.decodeFunctionResult(read.fn, answer.result))
      const outcome = "[" + read.entry.outputs.map((output, k) => expression(output.type, values[k])).join(", ") + "]"
      if (lastMocked.get(call) === outcome) return
      lastMocked.set(call, outcome)
      mockCount += 1
      replay.push(`returns(${call}, ${outcome})`)
    })

    const timestamp = await chain.timestamp(block)
    for (const event of blockEvents) {
      const { name, args } = event
      const at = `FUND, ${block}, "${timestamp}", "${event.transactionHash}", ${event.logIndex}`
      if (name === "FundTreasury") {
        replay.push(`fundTreasury(${at}, "${args.amount}", "${args.treasuryBalance}")`)
      } else if (name === "DistributionPeriodStarted") {
        replay.push(`periodStarted(${at}, "${args.distributionId}", "${args.startBlock}", "${args.endBlock}")`)
      } else if (name === "ProposalCreated") {
        replay.push(
          `proposalCreated(${at}, ${text(args.proposalId)}, ${text(args.proposer.toLowerCase())}, ${list(args.targets.map((target) => target.toLowerCase()))}, ` +
            `${list(args.values)}, ${list(args.signatures)}, ${list(args.calldatas)}, "${args.startBlock}", "${args.endBlock}", ${text(args.description)})`
        )
      } else if (name === "VoteCast") {
        replay.push(
          `voteCast(${at}, ${text(args.voter.toLowerCase())}, ${text(args.proposalId)}, ${args.support}, "${args.weight}", ${text(args.reason)})`
        )
      } else if (name === "FundedSlateUpdated") {
        replay.push(`slateUpdated(${at}, "${args.distributionId}", "${args.fundedSlateHash}")`)
      } else if (name === "ProposalExecuted") {
        replay.push(`proposalExecuted(${at}, ${text(args.proposalId)})`)
      } else if (name === "DelegateRewardClaimed") {
        replay.push(`rewardClaimed(${at}, ${text(args.delegateeAddress.toLowerCase())}, "${args.distributionId}", "${args.rewardClaimed}")`)
      } else {
        throw new Error(`no call for the event ${name}`)
      }
    }
  }

  /********************/
  /*** Expectations ***/
  /********************/

  // one call for each entity: its fields in the order its kind of entity first showed them
  const checks = await grantExpectations(chain, config.grants, events, headBlock, KINDS)
  const fieldsOf = new Map() // entity -> its fields
  const entities = new Map() // entity|id -> { entity, id, values: field -> value }
  const expected = []
  for (const check of checks) {
    if (check.kind === "count") {
      expected.push(`assert.entityCount("${check.entity}", ${check.count})`)
      continue
    }
    if (!fieldsOf.has(check.entity)) fieldsOf.set(check.entity, [])
    if (!fieldsOf.get(check.entity).includes(check.field)) fieldsOf.get(check.entity).push(check.field)
    const key = `${check.entity}|${check.id}`
    if (!entities.has(key)) entities.set(key, { entity: check.entity, id: check.id, values: new Map() })
    entities.get(key).values.set(check.field, check.value)
  }
  for (const { entity, id, values } of entities.values()) {
    const row = fieldsOf.get(entity).map((field) => {
      if (!values.has(field)) return "SKIP"
      return values.get(field) === null ? "UNSET" : text(values.get(field))
    })
    expected.push(`check("${entity}", ${text(id)}, ${entity}_FIELDS, [${row.join(", ")}])`)
  }

  /*****************/
  /*** The test  ***/
  /*****************/

  const chunks = (lines) => {
    const groups = []
    for (let start = 0; start < lines.length; start += LINES_PER_FUNCTION) groups.push(lines.slice(start, start + LINES_PER_FUNCTION))
    return groups
  }
  const replayFunctions = chunks(replay)
  const expectationFunctions = chunks(expected)

  const out = []
  out.push(`// GENERATED by integration/record-grants.js from ${config.network}, up to block ${headBlock}.`)
  out.push(`// Do not edit: run it again to record a later block.`)
  out.push(`//`)
  out.push(`// Every event the grant fund of ${path.relative(ROOT, configPath)} has emitted: ${events.length} events in ${byBlock.size} blocks. ${mockCount} contract`)
  out.push(`// reads are mocked with what the fund returned at the end of each block, and ${checks.length} checks compare the`)
  out.push(`// entities with the chain at block ${headBlock}. H, X and D are the tables of accounts and proposal ids below.`)
  out.push(`import { assert, clearStore, describe, log, test } from "matchstick-as/assembly/index"`)
  out.push(``)
  out.push(`import {`)
  out.push(`  SKIP, UNSET, check, fundTreasury, periodStarted, proposalCreated, proposalExecuted, rewardClaimed, slateUpdated, voteCast`)
  out.push(`} from "../utils/grant-replay"`)
  out.push(`import { A, F, U, UA, returns } from "../utils/replay"`)
  out.push(``)
  for (const read of Object.values(READS)) out.push(`const ${read.constant} = "${read.signature}"`)
  out.push(``)
  out.push(`const FUND = "${fund}"`)
  out.push(``)
  out.push(`// the accounts that proposed, voted or claimed, without the 0x`)
  out.push(`const H: string[] = [`)
  for (const bare of accounts) out.push(`  "${bare}",`)
  out.push(`]`)
  out.push(``)
  out.push(`// the proposal ids as 64 hex digits, and in decimal`)
  out.push(`const X: string[] = [`)
  for (const id of proposalIds) out.push(`  "${id.toString(16).padStart(64, "0")}",`)
  out.push(`]`)
  out.push(`const D: string[] = [`)
  for (const id of proposalIds) out.push(`  "${id}",`)
  out.push(`]`)
  out.push(``)
  out.push(`// the fields checked of each kind of entity, in the order their values are given`)
  for (const [entity, fields] of fieldsOf) out.push(`const ${entity}_FIELDS: string[] = [${fields.map((field) => `"${field}"`).join(", ")}]`)
  replayFunctions.forEach((lines, i) => {
    out.push(``)
    out.push(`function replay${i + 1}(): void {`)
    out.push(...lines.map((line) => `  ${line}`))
    out.push(`}`)
  })
  expectationFunctions.forEach((lines, i) => {
    out.push(``)
    out.push(`function expectations${i + 1}(): void {`)
    out.push(...lines.map((line) => `  ${line}`))
    out.push(`}`)
  })
  out.push(``)
  out.push(`describe("the grant fund of ${config.network}", () => {`)
  out.push(`  test("every event up to block ${headBlock} is handled, and the entities match the chain", () => {`)
  replayFunctions.forEach((lines, i) => out.push(`    replay${i + 1}()`))
  expectationFunctions.forEach((lines, i) => out.push(`    expectations${i + 1}()`))
  out.push(`    log.info("replayed the grant fund of ${config.network}: ${events.length} events, ${checks.length} checks", [])`)
  out.push(`    clearStore()`)
  out.push(`  })`)
  out.push(`})`)
  out.push(``)

  // a recording that needs none of a kind of value would import its helper for nothing
  let test = out.join("\n")
  for (const [helpers, source] of [
    [["A", "F", "U", "UA", "returns"], "../utils/replay"],
    [["SKIP", "UNSET", "check", "fundTreasury", "periodStarted", "proposalCreated", "proposalExecuted", "rewardClaimed", "slateUpdated", "voteCast"], "../utils/grant-replay"]
  ]) {
    const body = test.slice(test.indexOf(`const FUND =`))
    const needed = helpers.filter((helper) => new RegExp(`\\b${helper}\\b`).test(body))
    test = test.replace(
      new RegExp(`import \\{[^}]*\\} from "${source.replace(/[./]/g, "\\$&")}"`),
      `import { ${needed.join(", ")} } from "${source}"`
    )
  }

  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, test)
  console.log(
    `recorded ${events.length} events in ${byBlock.size} blocks, ${mockCount} mocked reads and ` +
      `${checks.length} checks to ${path.relative(ROOT, target)}`
  )
}

main().catch((error) => {
  console.error(`record-grants: ${error.message}`)
  process.exit(1)
})
