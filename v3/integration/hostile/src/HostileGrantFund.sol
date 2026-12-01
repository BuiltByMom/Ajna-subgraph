// SPDX-License-Identifier: MIT
pragma solidity ^0.8.18;

/// @notice Stands in for the grant fund, the AJNA token or the burn wrapper when attacking an
///         indexer. It emits any of their events with any arguments, including text that is not
///         text and events the real contracts would never emit in that order. It answers a call
///         only as it was told to, and reverts every other, which is what an indexer sees of a
///         fund its node cannot read.
/// @dev    Used by integration/hostile.js only. It has no access control.
contract HostileGrantFund {
    // the grant fund's events
    event FundedSlateUpdated(uint256 indexed distributionId, bytes32 indexed fundedSlateHash);
    event DistributionPeriodStarted(uint256 indexed distributionId, uint256 startBlock, uint256 endBlock);
    event DelegateRewardClaimed(address indexed delegateeAddress, uint256 indexed distributionId, uint256 rewardClaimed);
    event FundTreasury(uint256 amount, uint256 treasuryBalance);
    event ProposalExecuted(uint256 proposalId);
    event ProposalCreated(
        uint256 proposalId,
        address proposer,
        address[] targets,
        uint256[] values,
        string[] signatures,
        bytes[] calldatas,
        uint256 startBlock,
        uint256 endBlock,
        string description
    );
    event VoteCast(address indexed voter, uint256 proposalId, uint8 support, uint256 weight, string reason);
    // the AJNA token's
    event DelegateChanged(address indexed delegator, address indexed fromDelegate, address indexed toDelegate);
    event DelegateVotesChanged(address indexed delegate, uint256 previousBalance, uint256 newBalance);
    // the burn wrapper's
    event Transfer(address indexed from, address indexed to, uint256 value);

    mapping(bytes32 => bytes) internal answers;
    mapping(bytes32 => bool) internal answered;

    /// @notice Sets what the contract answers from now on to a call with exactly this calldata.
    function setAnswer(bytes calldata call_, bytes calldata answer_) external {
        answers[keccak256(call_)]  = answer_;
        answered[keccak256(call_)] = true;
    }

    function fundTreasury(uint256 amount_, uint256 treasuryBalance_) external {
        emit FundTreasury(amount_, treasuryBalance_);
    }

    function startPeriod(uint256 distributionId_, uint256 endBlock_) external {
        emit DistributionPeriodStarted(distributionId_, block.number, endBlock_);
    }

    /// @param description_ Any bytes: the event declares them a string, and nothing checks that they are text.
    function propose(
        uint256 proposalId_,
        address[] calldata targets_,
        uint256[] calldata values_,
        bytes[] calldata calldatas_,
        uint256 endBlock_,
        bytes calldata description_
    ) external {
        emit ProposalCreated(
            proposalId_, msg.sender, targets_, values_, new string[](targets_.length), calldatas_, block.number, endBlock_, string(description_)
        );
    }

    /// @notice A proposal of one call whose description is `length_` times the letter "A", built in memory.
    function proposeLong(uint256 proposalId_, address target_, bytes calldata calldata_, uint256 endBlock_, uint256 length_) external {
        address[] memory targets = new address[](1);
        targets[0] = target_;
        bytes[] memory calldatas = new bytes[](1);
        calldatas[0] = calldata_;

        bytes memory description = new bytes(length_);
        assembly {
            let words := div(add(length_, 31), 32)
            for { let i := 0 } lt(i, words) { i := add(i, 1) } {
                mstore(add(add(description, 0x20), mul(i, 32)), 0x4141414141414141414141414141414141414141414141414141414141414141)
            }
        }
        emit ProposalCreated(
            proposalId_, msg.sender, targets, new uint256[](1), new string[](1), calldatas, block.number, endBlock_, string(description)
        );
    }

    function vote(uint256 proposalId_, uint8 support_, uint256 weight_, bytes calldata reason_) external {
        emit VoteCast(msg.sender, proposalId_, support_, weight_, string(reason_));
    }

    function updateSlate(uint256 distributionId_, bytes32 slateHash_) external {
        emit FundedSlateUpdated(distributionId_, slateHash_);
    }

    function execute(uint256 proposalId_) external {
        emit ProposalExecuted(proposalId_);
    }

    function claim(uint256 distributionId_, uint256 reward_) external {
        emit DelegateRewardClaimed(msg.sender, distributionId_, reward_);
    }

    function delegate(address delegator_, address fromDelegate_, address toDelegate_) external {
        emit DelegateChanged(delegator_, fromDelegate_, toDelegate_);
    }

    /// @notice One delegation to `toDelegate_` for each of `count_` delegators, numbered up from `first_`.
    function delegateMany(uint160 first_, uint160 count_, address toDelegate_) external {
        for (uint160 i = 0; i < count_; ++i) {
            emit DelegateChanged(address(first_ + i), address(0), toDelegate_);
        }
    }

    function votesChanged(address delegate_, uint256 previousBalance_, uint256 newBalance_) external {
        emit DelegateVotesChanged(delegate_, previousBalance_, newBalance_);
    }

    function transfer(address from_, address to_, uint256 value_) external {
        emit Transfer(from_, to_, value_);
    }

    /// @dev Answers a call as `setAnswer` said to, and reverts any other.
    fallback() external {
        bytes32 key = keccak256(msg.data);
        if (!answered[key]) revert("hostile");
        bytes memory data = answers[key];
        assembly { return(add(data, 32), mload(data)) }
    }
}
